"""합주 방 — 여러 기기가 같은 곡을 같은 순간에 재생한다. 방은 하나, 조작은 방을 연 사람만.

서버는 소리를 보내지 않는다. **기준 시계**와 **방의 상태**만 준다:

  transport = {song, pos, rate, loop, count, play}
  play = {at, pos, dur, clicks, lead} — 서버 시각 at(ms)에 곡의 pos(초)가 소리 난다. null 이면 pos 에 멈춤

기기는 핑으로 서버 시계를 재고(now 가 실린 pong), 받아 둔 트랙을 그 시각에 맞춰 스스로 튼다
(web/src/lib/ensemble.ts). 그래서 재생 중에 연결이 끊겨도 소리는 이어지고, 늦게 들어온 기기도
지금 자리에서 합류한다. 구간 반복이 몇 바퀴째인지도 기기가 이 값으로 똑같이 계산한다.

방은 메모리에만 있다 — 서버를 다시 띄우면 닫힌다. 모든 처리는 이벤트 루프 안에서 하므로 잠금이 없다.

웹소켓은 HTTP 미들웨어(access.middleware)를 거치지 않는다. 접속 제한·다른 사이트에서 여는 것(Origin)은
여기서 직접 막는다.
"""
from __future__ import annotations

import asyncio
import json
import math
import re
import time
from typing import Optional
from urllib.parse import urlsplit

from fastapi import WebSocket, WebSocketDisconnect

import access
from config import CORS_ORIGINS

MAX_MEMBERS = 16
MAX_MESSAGE = 4000
# 방을 연 사람이 끊기고 이만큼 지나면 다른 사람이 이어받을 수 있다
TAKEOVER_SEC = 10
# 아무도 없는 방은 이만큼 뒤에 닫힌다 (새로고침·잠깐 끊긴 것으로는 안 닫히게)
EMPTY_SEC = 600


def now_ms() -> float:
    """기준 시계. 벽시계는 NTP 로 튈 수 있어 단조 시계를 쓴다 (기기는 차이만 재므로 0 이 언제든 상관없다)"""
    return time.monotonic() * 1000


class Member:
    def __init__(self, n: int, ws: WebSocket, name: str, device: str):
        self.n = n
        self.ws = ws
        self.name = name
        self.device = device
        self.song: Optional[str] = None
        self.ready = False
        self.pct = 0
        self.rtt = 0.0
        self.trim = 0

    def public(self) -> dict:
        return {"n": self.n, "name": self.name, "device": self.device, "song": self.song,
                "ready": self.ready, "pct": self.pct, "rtt": round(self.rtt), "trim": self.trim}


class Room:
    def __init__(self, host: str, host_name: str):
        self.host = host                # 방을 연 창의 비밀 id (참여자에게 보내지 않는다)
        self.host_name = host_name
        self.host_left: Optional[float] = None
        self.members: dict[str, Member] = {}
        self.seq = 0
        self.empty_since: Optional[float] = None
        self.transport = {"song": None, "pos": 0.0, "rate": 1.0, "loop": None, "count": 4, "play": None}
        # 음소거·솔로한 트랙 이름. transport 와 따로 둔다 — 재생 중에 바꿔도 재생 약속을 건드리지 않게
        self.mix = {"muted": [], "solo": []}


_JOB_ID = re.compile(r"[0-9a-f]{6,32}")
room: Optional[Room] = None
# 탭을 열어 둔 모든 연결 (방에 안 들어왔어도 방이 있는지는 본다): 창 id → 소켓
clients: dict[str, WebSocket] = {}


def _num(v, lo: float, hi: float) -> float:
    if isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v) or not lo <= v <= hi:
        raise ValueError("숫자가 범위를 벗어났습니다.")
    return float(v)


def change_mix(mix: dict, d: dict) -> dict:
    """버튼 하나(트랙 key 의 음소거 또는 솔로)만 바꾼다 — 연달아 눌러도 앞의 것이 사라지지 않게"""
    which, key, on = d.get("which"), d.get("key"), d.get("on")
    if which not in ("muted", "solo") or not isinstance(key, str) or not 0 < len(key) <= 60 or not isinstance(on, bool):
        raise ValueError("음소거·솔로 요청이 올바르지 않습니다.")
    keys = [k for k in mix[which] if k != key] + ([key] if on else [])
    return {**mix, which: keys[-40:]}


def parse_transport(d: dict) -> dict:
    """방장이 보낸 상태를 검사한다. 틀리면 ValueError."""
    song = d.get("song")
    if song is not None and not (isinstance(song, str) and _JOB_ID.fullmatch(song)):
        raise ValueError("곡이 올바르지 않습니다.")
    out = {"song": song, "pos": _num(d.get("pos", 0), 0, 36000), "rate": _num(d.get("rate", 1), 0.5, 1.5),
           "loop": None, "count": int(_num(d.get("count", 0), 0, 16)), "play": None}
    lp = d.get("loop")
    if lp is not None:
        s, e = _num(lp.get("start"), 0, 36000), _num(lp.get("end"), 0, 36000)
        if e - s < 0.2:
            raise ValueError("반복 구간이 너무 짧습니다.")
        out["loop"] = {"start": s, "end": e, "from": int(_num(lp.get("from"), -1000, 100000)),
                       "to": int(_num(lp.get("to"), -1000, 100000)), "label": str(lp.get("label") or "")[:60]}
    p = d.get("play")
    if p is not None:
        if song is None:
            raise ValueError("곡을 먼저 골라야 합니다.")
        now = now_ms()
        out["play"] = {"at": _num(p.get("at"), now - 10_000, now + 60_000),
                       "pos": _num(p.get("pos"), 0, 36000), "dur": _num(p.get("dur"), 0, 36000),
                       "clicks": int(_num(p.get("clicks", 0), 0, 16)), "lead": _num(p.get("lead", 0), 0, 60)}
    return out


def _state(cid: str) -> dict:
    """이 창이 볼 방의 모습"""
    r = room
    if r is None:
        return {"t": "state", "room": None}
    me = r.members.get(cid)
    host = r.members.get(r.host)
    away = r.host_left is not None and time.monotonic() - r.host_left >= TAKEOVER_SEC
    return {"t": "state", "room": {
        "hostName": r.host_name, "hostN": host.n if host else None, "hostAway": host is None,
        "canTake": me is not None and host is None and away,
        "me": me.n if me else None, "isHost": cid == r.host,
        "members": [m.public() for m in r.members.values()],
        "transport": r.transport, "mix": r.mix,
    }}


async def _send(ws: WebSocket, data: dict) -> None:
    try:
        # 한 기기가 막혀도 나머지가 기다리지 않게
        await asyncio.wait_for(ws.send_text(json.dumps(data, ensure_ascii=False)), 5)
    except Exception:
        pass        # 끊긴 연결은 받는 쪽 루프가 정리한다


async def _broadcast() -> None:
    await asyncio.gather(*(_send(ws, _state(cid)) for cid, ws in list(clients.items())))


def _leave(cid: str) -> bool:
    """방에서 뺀다. 방장이면 자리를 비운 것으로 둔다(돌아오면 다시 방장)."""
    r = room
    if r is None or r.members.pop(cid, None) is None:
        return False
    if cid == r.host:
        r.host_left = time.monotonic()
        asyncio.get_running_loop().call_later(TAKEOVER_SEC + 0.1, _later)
    if not r.members:
        r.empty_since = time.monotonic()
        asyncio.get_running_loop().call_later(EMPTY_SEC + 1, _later)
    return True


def _later() -> None:
    """시간이 지나 달라지는 것: 빈 방 닫기, 이어받기 버튼 보이기"""
    global room
    if room and not room.members and room.empty_since is not None \
            and time.monotonic() - room.empty_since >= EMPTY_SEC:
        room = None
    asyncio.ensure_future(_broadcast())


def _join(cid: str, ws: WebSocket, name: str, device: str) -> None:
    r = room
    if r is None:
        raise ValueError("열린 합주 방이 없습니다.")
    old = r.members.get(cid)
    if old is None and len(r.members) >= MAX_MEMBERS:
        raise ValueError(f"합주 방은 {MAX_MEMBERS}대까지 들어올 수 있습니다.")
    if old:
        old.ws = ws
    else:
        r.seq += 1
        r.members[cid] = Member(r.seq, ws, name, device)
    r.empty_since = None
    if cid == r.host:
        r.host_left = None


def _same_origin(ws: WebSocket) -> bool:
    """다른 사이트가 이 PC(로그인 없는 주소)의 방을 조작하지 못하게 한다. 브라우저는 언제나 Origin 을 보낸다."""
    origin = ws.headers.get("origin")
    if not origin:
        return True
    hosts = {ws.headers.get("host"), ws.headers.get("x-forwarded-host")}
    return urlsplit(origin).netloc in hosts or origin in CORS_ORIGINS


def _allowed(ws: WebSocket):
    who = access.classify(ws)
    dv = access.store.device_for(ws.cookies.get(access.DEVICE_COOKIE, ""))
    return who, dv, access._denied(who, dv) is None


async def endpoint(ws: WebSocket) -> None:
    global room
    who, dv, ok = _allowed(ws)
    cid = ws.query_params.get("id", "")
    if not ok or not _same_origin(ws) or not 16 <= len(cid) <= 64:
        access._log(who, dv, "WS /api/ensemble 403")
        await ws.close(code=1008)
        return
    await ws.accept()
    name = access.owner_name(who, dv)
    device = ws.query_params.get("device", "")[:20]
    access._log(who, dv, "WS /api/ensemble 연결")
    old = clients.get(cid)
    clients[cid] = ws
    if old is not None:
        try:
            await old.close(code=4000)      # 같은 창이 다시 연결했다 (끊긴 줄 모르는 옛 연결)
        except Exception:
            pass
    try:
        await _send(ws, _state(cid))
        while True:
            raw = await ws.receive_text()
            got = now_ms()      # 시계: 받은 순간을 바로 적는다
            if len(raw) > MAX_MESSAGE:
                await ws.close(code=1009)
                return
            try:
                m = json.loads(raw)
                t = m.get("t")
                if t == "ping":
                    await _send(ws, {"t": "pong", "c": m.get("c"), "r": got, "s": now_ms()})
                    if not _allowed(ws)[2]:     # 쓰는 중에 기기를 차단했다
                        await ws.close(code=1008)
                        return
                    continue
                if t == "open":
                    if room is not None and room.members:
                        raise ValueError("이미 합주 방이 열려 있습니다.")
                    room = Room(cid, name)
                    _join(cid, ws, name, device)
                elif t == "join":
                    _join(cid, ws, name, device)
                elif t == "leave":
                    _leave(cid)
                elif room is None or cid not in room.members:
                    raise ValueError("합주 방에 들어와 있지 않습니다.")
                elif t == "status":
                    me = room.members[cid]
                    me.song = str(m.get("song") or "")[:40] or None
                    me.ready = bool(m.get("ready"))
                    me.pct = int(_num(m.get("pct", 0), 0, 100))
                    me.rtt = _num(m.get("rtt", 0), 0, 60_000)
                    me.trim = int(_num(m.get("trim", 0), -1000, 1000))
                elif t == "take":
                    if room.host in room.members or room.host_left is None \
                            or time.monotonic() - room.host_left < TAKEOVER_SEC:
                        raise ValueError("방을 연 사람이 아직 있습니다.")
                    room.host, room.host_name, room.host_left = cid, name, None
                elif cid != room.host:
                    raise ValueError("방을 연 사람만 조작할 수 있습니다.")
                elif t == "set":
                    tr = parse_transport(m.get("transport") or {})
                    if tr["song"] and access.job_guard and not access.job_guard(tr["song"], who, dv):
                        raise ValueError("볼 수 없는 곡입니다.")
                    room.transport = tr
                elif t == "mix":
                    room.mix = change_mix(room.mix, m)
                elif t == "measure":
                    # 마이크로 맞추기: 모든 기기가 이 순서로 차례차례 소리를 낸다 (web/src/lib/micCalib.ts)
                    if room.transport["play"]:
                        raise ValueError("재생을 멈추고 재야 합니다.")
                    msg = {"t": "measure", "at": now_ms() + 2000, "order": [x.n for x in room.members.values()]}
                    await asyncio.gather(*(_send(x.ws, msg) for x in list(room.members.values())))
                    continue
                elif t == "trims":
                    trims = {str(k): int(_num(v, -1000, 1000)) for k, v in m.get("trims").items()}
                    await asyncio.gather(*(_send(x.ws, {"t": "trim", "ms": trims[str(x.n)]})
                                           for x in list(room.members.values()) if str(x.n) in trims))
                    continue        # 기기가 받은 값을 status 로 알려 오면 모두에게 퍼진다
                elif t == "close":
                    room = None
                else:
                    raise ValueError("모르는 요청입니다.")
            except (ValueError, TypeError, AttributeError) as e:
                await _send(ws, {"t": "error", "detail": str(e) if isinstance(e, ValueError) else "잘못된 요청입니다."})
                continue
            await _broadcast()
    except (WebSocketDisconnect, RuntimeError):
        pass
    finally:
        if clients.get(cid) is ws:
            del clients[cid]
            if _leave(cid):
                await _broadcast()
