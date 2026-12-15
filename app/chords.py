"""마디별 코드(화음) — 베이스 + 나머지 악기(other) 트랙에서 초안을 찾고, 사람이 고친다.

자동 결과는 초안이다. 악기가 빽빽하거나 코드가 빨리 바뀌는 곳, 7·sus 같은 세부 표기는 자주 틀린다.

반 마디마다 하나씩 찾는다(마디당 최대 2개). 저장은 마디 번호가 아니라 **시각**으로 한다 —
송 맵 버전을 바꾸거나 1마디 위치를 다시 잡아도, 보여 줄 때 지금 마디에 맞춰 다시 나눈다.

_chords.json: {"version": 1, "at": 시각, "segs": [{"s": 초, "e": 초, "c": "Gm7", "edited"?: true}]}
  c 가 "" 이면 코드 없음. edited 는 사람이 고친 것 — 다시 찾아도 덮어쓰지 않는다.
"""
from __future__ import annotations

import json
import math
import os
import re
import threading
import time
import traceback
from pathlib import Path
from typing import Optional

import numpy as np

import audio_io

FILE = "_chords.json"
SR = 22050
HOP = 512

SHARP = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"]
FLAT = ["C", "Db", "D", "Eb", "E", "F", "Gb", "G", "Ab", "A", "Bb", "B"]
# 장조 으뜸음이 이 안이면 플랫으로 적는다 (F Bb Eb Ab Db)
FLAT_KEYS = {5, 10, 3, 8, 1}

# 이름, 구성음(반음), 감점 — 음이 많은 코드는 무엇이든 잘 맞아 버리므로 조금 깎는다
QUALITIES = [("", (0, 4, 7), 0.0), ("m", (0, 3, 7), 0.0), ("7", (0, 4, 7, 10), 0.04),
             ("maj7", (0, 4, 7, 11), 0.04), ("m7", (0, 3, 7, 10), 0.04),
             ("sus4", (0, 5, 7), 0.05), ("dim", (0, 3, 6), 0.05)]
BASS_WEIGHT = 0.5      # 베이스가 근음을 치는 만큼
KEY_BONUS = 0.03       # 조 안의 코드
SWITCH_IN_BAR = 0.05   # 마디 한가운데에서 바뀌려면 이만큼은 더 맞아야 한다
SILENCE_DB = 45.0      # 곡의 큰 소리보다 이만큼 작으면 소리 없음

# 직접 적는 코드: 근음 + 나머지 + (선택) /베이스
_CHORD = re.compile(r"^[A-G](?:#|b)?[0-9A-Za-z+\-#()°øΔ]{0,12}(?:/[A-G](?:#|b)?)?$")

_lock = threading.Lock()
_status: dict[str, dict] = {}          # 곡 id → {"status": running|error, "error": …}
_run_lock = threading.Lock()           # 한 번에 한 곡만 (서버 CPU 2코어)


class ChordError(ValueError):
    pass


# ---------------------------------------------------------------- 저장

def load(d: Path) -> Optional[dict]:
    try:
        doc = json.loads((d / FILE).read_text(encoding="utf-8"))
        return doc if isinstance(doc.get("segs"), list) else None
    except (OSError, ValueError, AttributeError):
        return None


def _save(d: Path, segs: list[dict]) -> None:
    segs = sorted((s for s in segs if s["e"] - s["s"] > 0.02), key=lambda s: s["s"])
    tmp = d / (FILE + ".tmp")
    tmp.write_text(json.dumps({"version": 1, "at": time.time(), "segs": segs}, ensure_ascii=False,
                              separators=(",", ":")), encoding="utf-8")
    os.replace(tmp, d / FILE)


# ---------------------------------------------------------------- 마디 ↔ 시각

def slots(bars: list[dict], duration: float) -> list[tuple[int, float, float]]:
    """[(마디, 시작, 끝)] — 마디마다 하나나 둘. 홀수 박이면 앞쪽이 한 박 길다 (3/4 → 2박 + 1박)."""
    out = []
    for i, b in enumerate(bars):
        n = int(b["beats_per_bar"])
        step = 60.0 / float(b["bpm"]) * 4.0 / int(b["beat_unit"])
        a = float(b["start"])
        z = a + n * step
        if i + 1 < len(bars):
            z = min(z, float(bars[i + 1]["start"]))   # 다시 맞춘 마디면 다음 마디 시작까지만
        z = min(z, duration)
        a = max(0.0, a)
        if z - a < 0.1:
            continue
        m = float(b["start"]) + math.ceil(n / 2) * step
        if n >= 2 and a + 0.05 < m < z - 0.05:
            out += [(b["bar"], a, m), (b["bar"], m, z)]
        else:
            out.append((b["bar"], a, z))
    return out


def by_bar(segs: list[dict], bars: list[dict], duration: float) -> dict[str, list[str]]:
    """지금 송 맵의 마디마다 코드 1~2개. 앞뒤 반 마디가 같으면 하나로 합친다."""
    out: dict[str, list[str]] = {}
    segs = sorted(segs, key=lambda s: s["s"])
    k = 0
    for bar, a, z in slots(bars, duration):
        while k < len(segs) and segs[k]["e"] <= a:
            k += 1
        best, name = 0.0, ""
        i = k
        while i < len(segs) and segs[i]["s"] < z:
            o = min(z, segs[i]["e"]) - max(a, segs[i]["s"])
            if o > best:
                best, name = o, segs[i]["c"]
            i += 1
        out.setdefault(str(bar), []).append(name if best >= (z - a) * 0.3 else "")
    for key, v in out.items():
        if len(v) == 2 and v[0] == v[1]:
            out[key] = v[:1]
    return {key: v for key, v in out.items() if any(v)}


def _cut(segs: list[dict], a: float, z: float) -> list[dict]:
    """[a, z) 를 비운다."""
    out = []
    for s in segs:
        if s["e"] <= a or s["s"] >= z:
            out.append(s)
            continue
        if s["s"] < a:
            out.append({**s, "e": a})
        if s["e"] > z:
            out.append({**s, "s": z})
    return out


def clean_name(c: object) -> str:
    """직접 적은 코드 이름을 다듬는다. 근음은 대문자로, ♯♭ 는 #b 로."""
    s = str(c or "").strip().replace("♯", "#").replace("♭", "b")
    if not s or s == "-":
        return ""
    s = re.sub(r"(^|/)([a-g])", lambda m: m.group(1) + m.group(2).upper(), s)   # gm7 → Gm7, f/a → F/A
    if not _CHORD.match(s):
        raise ChordError(f"코드로 읽을 수 없습니다: {s[:20]} (예: Gm7, C#m, F/A)")
    return s


def edit(d: Path, bars: list[dict], duration: float, bar: int, names: list) -> None:
    """한 마디를 고친다. names 는 [](비움) · [마디 전체] · [앞 반, 뒤 반]."""
    if not isinstance(names, list) or len(names) > 2:
        raise ChordError("한 마디에 코드는 2개까지입니다.")
    names = [clean_name(c) for c in names] or [""]
    sl = [(a, z) for b, a, z in slots(bars, duration) if b == bar]
    if not sl:
        raise ChordError("송 맵에 없는 마디입니다.")
    if len(names) == 2 and len(sl) == 1:
        raise ChordError("이 마디는 짧아서 코드를 하나만 넣을 수 있습니다.")
    with _lock:
        segs = _cut((load(d) or {}).get("segs", []), sl[0][0], sl[-1][1])
        for i, (a, z) in enumerate(sl):
            segs.append({"s": round(a, 4), "e": round(z, 4), "c": names[min(i, len(names) - 1)], "edited": True})
        _save(d, segs)


# ---------------------------------------------------------------- 찾기

def _unit(v: np.ndarray) -> np.ndarray:
    return v / (np.linalg.norm(v, axis=0, keepdims=True) + 1e-9)


def _major_key(profile: np.ndarray) -> int:
    """곡 전체 음 분포에서 조를 짐작한다 (나란한조는 같은 조표라 장조 하나로). 반환: 장조 으뜸음."""
    scale = np.zeros(12)
    scale[[0, 2, 4, 5, 7, 9, 11]] = 1
    return int(np.argmax([profile @ np.roll(scale, k) for k in range(12)]))


def analyze(bass: np.ndarray, other: np.ndarray, sl: list[tuple[int, float, float]], sr: int = SR) -> list[str]:
    """반 마디마다 코드 이름. 소리가 없으면 ""."""
    import librosa

    tuning = librosa.estimate_tuning(y=other, sr=sr)   # 반음 안쪽으로 어긋난 조율
    cb = librosa.feature.chroma_cqt(y=bass, sr=sr, hop_length=HOP, tuning=tuning, norm=None,
                                    fmin=librosa.note_to_hz("C1"), n_octaves=3)
    co = librosa.feature.chroma_cqt(y=other, sr=sr, hop_length=HOP, tuning=tuning, norm=None,
                                    fmin=librosa.note_to_hz("C3"), n_octaves=4)

    def rms(y: np.ndarray, a: float, z: float) -> float:
        seg = y[int(a * sr):int(z * sr)]
        return float(np.sqrt(np.mean(seg ** 2))) if seg.size else 0.0

    def mean(c: np.ndarray, a: float, z: float) -> np.ndarray:
        i = min(int(a * sr / HOP), c.shape[1] - 1)
        return c[:, i:max(i + 1, int(z * sr / HOP))].mean(1)

    if not sl:
        return []
    loud = np.array([[rms(bass, a, z), rms(other, a, z)] for _, a, z in sl])
    floor = loud.max(0) * 10 ** (-SILENCE_DB / 20) + 1e-5
    vb = np.array([mean(cb, a, z) if loud[i, 0] > floor[0] else np.zeros(12) for i, (_, a, z) in enumerate(sl)]).T
    vo = np.array([mean(co, a, z) if loud[i, 1] > floor[1] else np.zeros(12) for i, (_, a, z) in enumerate(sl)]).T
    vb, vo = _unit(vb), _unit(vo)
    silent = (vb.sum(0) < 1e-6) & (vo.sum(0) < 1e-6)

    key = _major_key(vo.sum(1) + vb.sum(1))
    scale = {(key + x) % 12 for x in (0, 2, 4, 5, 7, 9, 11)}
    names, templates, roots, prior = [], [], [], []
    note = FLAT if key in FLAT_KEYS else SHARP
    for r in range(12):
        for q, iv, cost in QUALITIES:
            tones = [(r + x) % 12 for x in iv]
            t = np.zeros(12)
            t[tones] = 1
            names.append(note[r] + q)
            templates.append(t / np.linalg.norm(t))
            roots.append(r)
            prior.append((KEY_BONUS if set(tones) <= scale else 0.0) - cost)
    score = np.array(templates) @ vo + BASS_WEIGHT * vb[roots] + np.array(prior)[:, None]  # (코드, 반 마디)

    # 마디 안에서 바뀌려면 감점 (한 음이 지나가는 것만으로 코드가 흔들리지 않게). 마디가 바뀌면 자유
    out = [""] * len(sl)
    i = 0
    while i < len(sl):
        two = i + 1 < len(sl) and sl[i + 1][0] == sl[i][0]
        if not two:
            if not silent[i]:
                out[i] = names[int(score[:, i].argmax())]
            i += 1
            continue
        a, b = score[:, i], score[:, i + 1]
        if silent[i] or silent[i + 1]:
            out[i] = "" if silent[i] else names[int(a.argmax())]
            out[i + 1] = "" if silent[i + 1] else names[int(b.argmax())]
        else:
            same = int((a + b).argmax())
            if a.max() + b.max() - SWITCH_IN_BAR > a[same] + b[same]:
                out[i], out[i + 1] = names[int(a.argmax())], names[int(b.argmax())]
            else:
                out[i] = out[i + 1] = names[same]
        i += 2
    return out


def _detect(d: Path, bass: Path, other: Path, bars: list[dict], duration: float) -> None:
    sl = slots(bars, duration)
    yb = audio_io.decode(bass, sample_rate=SR).mean(0)
    yo = audio_io.decode(other, sample_rate=SR).mean(0)
    names = analyze(yb, yo, sl)
    with _lock:
        kept = [s for s in (load(d) or {}).get("segs", []) if s.get("edited")]
        segs = [{"s": round(a, 4), "e": round(z, 4), "c": c} for (_, a, z), c in zip(sl, names)]
        for k in kept:                 # 사람이 고친 자리는 그대로 둔다
            segs = _cut(segs, k["s"], k["e"])
        _save(d, segs + kept)


def start(job_id: str, d: Path, bass: Optional[Path], other: Optional[Path],
          bars: list[dict], duration: float) -> None:
    """뒤에서 찾는다. 상태는 status() 로 본다."""
    if not bass or not other:
        raise ChordError("베이스와 나머지 악기(other) 트랙이 있어야 합니다. 보관함에서 '스템 추가' 를 먼저 해 주세요.")
    if not bars:
        raise ChordError("송 맵이 없어 마디를 모릅니다. 송 맵에서 1마디 1박과 BPM 을 먼저 잡아 주세요.")
    with _lock:
        if _status.get(job_id, {}).get("status") == "running":
            return
        _status[job_id] = {"status": "running", "error": None}

    def work() -> None:
        try:
            with _run_lock:
                _detect(d, bass, other, bars, duration)
            with _lock:
                _status.pop(job_id, None)
        except Exception as e:  # noqa: BLE001
            traceback.print_exc()
            with _lock:
                _status[job_id] = {"status": "error", "error": f"{type(e).__name__}: {e}"[:300]}

    threading.Thread(target=work, name="chords", daemon=True).start()


def status(job_id: str) -> dict:
    with _lock:
        return dict(_status.get(job_id) or {"status": "idle", "error": None})
