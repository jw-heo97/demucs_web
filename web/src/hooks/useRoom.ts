import { useCallback, useEffect, useRef, useState } from "react";
import { BASE } from "../api";
import type { Measure } from "../lib/micCalib";
import { ServerClock, deviceLabel, type RoomMix, type RoomState, type Transport } from "../lib/ensemble";

const SS_ID = "ensemble.id";
const SS_JOINED = "ensemble.joined";

function ss(k: string, v?: string | null): string | null {
  try {
    if (v === undefined) return sessionStorage.getItem(k);
    if (v === null) sessionStorage.removeItem(k);
    else sessionStorage.setItem(k, v);
  } catch {
    /* 사생활 보호 모드 — 새로고침하면 다시 참여해야 할 뿐 */
  }
  return null;
}

/** 이 창의 비밀 id. 방장은 이걸로 알아본다 — 새로고침하거나 잠깐 끊겨도 다시 방장이 되게 창에 기억한다 */
function windowId() {
  let id = ss(SS_ID);
  if (!id) {
    id = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
    ss(SS_ID, id);
  }
  return id;
}

/**
 * 합주 방 연결. 탭을 열어 둔 동안만 붙어 있고, 끊기면 다시 붙어 방에 돌아간다.
 * 핑을 주고받아 서버 시계를 잰다 (처음엔 몰아서, 그 뒤 0.5초마다).
 */
export function useRoom() {
  const [room, setRoom] = useState<RoomState | null>(null);
  /** 첫 상태를 받았나 (그 전엔 방이 없는 것인지 모른다) */
  const [loaded, setLoaded] = useState(false);
  const [online, setOnline] = useState(false);
  const [error, setError] = useState("");
  /** 같은 창을 복제해 다른 곳에서 열었다 — 서로 밀어내지 않게 다시 붙지 않는다 */
  const [replaced, setReplaced] = useState(false);
  const [retry, setRetry] = useState(0);
  /** 마이크로 맞추기: 지금 차례로 소리를 내는 약속 / 방장이 재서 보내 준 맞춤값 */
  const [measure, setMeasure] = useState<Measure | null>(null);
  const [given, setGiven] = useState<{ ms: number } | null>(null);
  const clock = useRef(new ServerClock()).current;
  const wsRef = useRef<WebSocket | null>(null);

  useEffect(() => {
    let alive = true;
    let timer = 0;
    let pinger = 0;
    const connect = () => {
      const u = new URL("/api/ensemble", BASE || location.href);
      u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
      u.searchParams.set("id", windowId());
      u.searchParams.set("device", deviceLabel());
      const ws = new WebSocket(u);
      wsRef.current = ws;
      let lastPong = performance.now();
      const ping = () => ws.readyState === 1 && ws.send(JSON.stringify({ t: "ping", c: performance.now() }));
      ws.onopen = () => {
        setOnline(true);
        lastPong = performance.now();
        if (ss(SS_JOINED)) ws.send(JSON.stringify({ t: "join" }));
        for (let i = 0; i < 10; i++) window.setTimeout(ping, i * 70);
        pinger = window.setInterval(() => {
          if (performance.now() - lastPong > 9000) ws.close();
          else ping();
        }, 500); // 자주 재야 덜 막힌 순간이 걸린다 (가장 빨리 다녀온 핑만 믿는다)
      };
      ws.onmessage = (e) => {
        const got = performance.now();
        const m = JSON.parse(e.data as string);
        if (m.t === "pong") {
          lastPong = got;
          clock.add(m.c, got, m.r, m.s);
        } else if (m.t === "state") {
          const r = m.room as RoomState | null;
          if (!r) ss(SS_JOINED, null);
          // 다시 붙어 방에 돌아가는 중이면 들어가기 전 모습은 건너뛴다 (재생이 잠깐 멈추지 않게)
          if (r && r.me === null && ss(SS_JOINED)) return;
          setRoom(r);
          setLoaded(true);
        } else if (m.t === "measure") setMeasure({ at: m.at, order: m.order });
        else if (m.t === "trim") setGiven({ ms: m.ms });
        else if (m.t === "error") setError(m.detail);
      };
      ws.onclose = (e) => {
        window.clearInterval(pinger);
        if (!alive || wsRef.current !== ws) return;
        setOnline(false);
        if (e.code === 4000) {
          setReplaced(true);
          return;
        }
        timer = window.setTimeout(connect, 1000);
      };
    };
    setReplaced(false);
    connect();
    return () => {
      alive = false;
      window.clearTimeout(timer);
      window.clearInterval(pinger);
      wsRef.current?.close();
      wsRef.current = null;
    };
  }, [retry, clock]);

  const send = useCallback((m: Record<string, unknown>) => {
    const ws = wsRef.current;
    if (ws?.readyState !== 1) {
      setError("서버와 연결이 끊겼습니다. 다시 연결하는 중입니다.");
      return false;
    }
    setError("");
    ws.send(JSON.stringify(m));
    return true;
  }, []);

  return {
    room,
    loaded,
    online,
    error,
    replaced,
    clock,
    open: () => {
      ss(SS_JOINED, "1");
      send({ t: "open" });
    },
    join: () => {
      ss(SS_JOINED, "1");
      send({ t: "join" });
    },
    leave: () => {
      ss(SS_JOINED, null);
      send({ t: "leave" });
    },
    close: () => send({ t: "close" }),
    measure,
    given,
    endMeasure: useCallback(() => setMeasure(null), []),
    startMeasure: () => send({ t: "measure" }),
    sendTrims: (trims: Record<number, number>) => send({ t: "trims", trims }),
    take: () => send({ t: "take" }),
    /** 방의 상태를 바꾼다 (방장만). 내 화면은 서버를 기다리지 않고 먼저 바꾼다 */
    set: (transport: Transport) => {
      if (send({ t: "set", transport })) setRoom((r) => r && { ...r, transport });
    },
    /** 음소거·솔로 (방장만) */
    flipMix: (which: keyof RoomMix, key: string, on: boolean) => {
      if (!send({ t: "mix", which, key, on })) return;
      setRoom((r) => r && { ...r, mix: { ...r.mix, [which]: [...r.mix[which].filter((k) => k !== key), ...(on ? [key] : [])] } });
    },
    status: useCallback((s: Record<string, unknown>) => {
      const ws = wsRef.current;
      if (ws?.readyState === 1) ws.send(JSON.stringify({ t: "status", ...s }));
    }, []),
    useHere: () => setRetry((n) => n + 1),
  };
}
