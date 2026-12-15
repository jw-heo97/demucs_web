import { useEffect, useRef, useState } from "react";
import { audioCtx, closeMic, openMic } from "../lib/audioCtx";
import type { RoomMember, ServerClock } from "../lib/ensemble";
import { MicTap, ROUNDS, SLOT, analyse, endOf, memberLabel, trimsOf, type Heard, type Measure } from "../lib/micCalib";

/** 방장: 마이크 한 대로 모든 기기의 ±ms 를 한번에 잰다 */
export function MicCalib({
  members,
  clock,
  measure,
  onStart,
  onTrims,
  onClose,
}: {
  members: RoomMember[];
  clock: ServerClock;
  /** 지금 재는 중인 약속 (서버가 모두에게 보낸 것) */
  measure: Measure | null;
  onStart: () => void;
  onTrims: (trims: Record<number, number>) => void;
  onClose: () => void;
}) {
  const [mics, setMics] = useState<MediaDeviceInfo[]>([]);
  /** 직접 고른 마이크 (비었으면 기본) / 실제로 열린 마이크 */
  const [mic, setMic] = useState("");
  const [opened, setOpened] = useState("");
  const [err, setErr] = useState("");
  const [level, setLevel] = useState(0);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ label: string; text: string; ok: boolean }[] | null>(null);
  const tap = useRef<MicTap | null>(null);
  const [ready, setReady] = useState(false);

  // 고른 마이크를 연다 (처음엔 기본 마이크)
  useEffect(() => {
    let alive = true;
    let stream: MediaStream | null = null;
    setReady(false);
    setErr("");
    void (async () => {
      try {
        if (!navigator.mediaDevices?.getUserMedia) throw new Error();
        const s = await openMic(mic || undefined);
        if (!alive) return closeMic(s);
        stream = s;
        const ctx = audioCtx();
        await ctx.resume();
        const t = await MicTap.open(ctx, s);
        if (!alive) return t.close();
        tap.current = t;
        // 마이크 이름은 허락을 받은 뒤에야 보인다
        const list = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === "audioinput");
        if (!alive) return;
        setMics(list);
        setOpened(s.getAudioTracks()[0]?.getSettings().deviceId || mic);
        setReady(true);
      } catch {
        if (alive) setErr("마이크를 쓸 수 없습니다. 브라우저의 마이크 권한을 확인해 주세요.");
      }
    })();
    const id = window.setInterval(() => setLevel(tap.current?.level ?? 0), 100);
    return () => {
      alive = false;
      window.clearInterval(id);
      tap.current?.close();
      tap.current = null;
      if (stream) closeMic(stream);
    };
  }, [mic]);

  // 서버가 시작 시각을 알려 오면 녹음하고, 끝나면 계산한다
  const live = useRef({ members, onTrims });
  live.current = { members, onTrims };
  useEffect(() => {
    if (!measure) return;
    const t = tap.current;
    const ctx = audioCtx();
    if (!t) return;
    t.start();
    setBusy(true);
    setResult(null);
    const names = new Map(live.current.members.map((m) => [m.n, memberLabel(m)]));
    // 소리를 다 받은 뒤엔 measure 가 비워져도 계산을 끝까지 한다
    let taken = false;
    const id = window.setTimeout(
      async () => {
        taken = true;
        const now = clock.now();
        const rec = t.stop();
        if (!rec || now === null) {
          setBusy(false);
          setErr("마이크 소리를 받지 못했습니다. 다시 해 주세요.");
          return;
        }
        const base = ctx.currentTime * 1000 - now;
        const heard = await analyse(rec, measure, ctx.sampleRate, (s) => ((s + base) / 1000) * ctx.sampleRate);
        if (!tap.current) return; // 그사이 창을 닫았다
        const ok = [...heard.values()].filter((h) => "late" in h).length;
        const trims = ok >= 2 ? trimsOf(heard, (n) => live.current.members.find((m) => m.n === n)?.trim ?? 0) : {};
        if (ok >= 2) live.current.onTrims(trims);
        const text = (n: number, h: Heard) =>
          "late" in h
            ? ok >= 2
              ? `${trims[n]}ms`
              : "들림 (비교할 기기가 없음)"
            : h.why === "none"
              ? "소리가 안 잡힘 — 그대로 둠"
              : "잴 때마다 값이 달라짐 — 그대로 둠";
        setResult([...heard].map(([n, h]) => ({ label: names.get(n) ?? `${n}번`, text: text(n, h), ok: ok >= 2 && "late" in h })));
        setBusy(false);
      },
      endOf(measure) - (clock.now() ?? measure.at) + 300,
    );
    return () => {
      if (taken) return;
      window.clearTimeout(id);
      t.keep = false;
      setBusy(false);
    };
  }, [measure, clock]);

  const sec = Math.ceil((members.length * ROUNDS * SLOT) / 1000) + 2;
  return (
    <div className="ens-mic">
      <div className="actions" style={{ marginTop: 0 }}>
        <b>마이크로 한번에 맞추기</b>
        <span style={{ flex: 1 }} />
        <button className="ghost" onClick={onClose}>
          닫기
        </button>
      </div>
      <ol className="meta">
        <li>실제로 쓸 이어폰을 귀에서 빼 한쪽씩 이 기기의 마이크에 바짝 대세요. 볼륨은 평소만큼.</li>
        <li>에어팟은 빼면 소리가 멈추거나 폰 스피커로 넘어갈 수 있습니다 — 폰의 블루투스 설정에서 '자동 귀 감지'를 꺼 두세요.</li>
        <li>이 기기는 유선 이어폰이나 스피커가 좋습니다. 블루투스 이어폰의 마이크는 고르지 마세요 (통화 모드로 바뀌어 지연이 달라집니다).</li>
      </ol>
      <div className="actions">
        {mics.length > 0 && (
          <select value={opened} onChange={(e) => setMic(e.target.value)} disabled={busy} aria-label="마이크">
            {mics.map((d, i) => (
              <option key={d.deviceId || i} value={d.deviceId}>
                {d.label || `마이크 ${i + 1}`}
              </option>
            ))}
          </select>
        )}
        <meter min={0} max={1} value={Math.sqrt(level)} aria-label="마이크 소리 크기" />
        <button onClick={onStart} disabled={!ready || busy || members.length < 2}>
          {busy ? "재는 중… 조용히" : `재기 (약 ${sec}초)`}
        </button>
      </div>
      {members.length < 2 && <div className="meta">다른 기기가 참여해야 잴 수 있습니다.</div>}
      {err && <div className="err">{err}</div>}
      {result && (
        <div>
          {result.map((x, i) => (
            <div key={i} className={x.ok ? "" : "err"}>
              {x.label}: {x.text}
            </div>
          ))}
          <div className="meta">
            {result.some((x) => x.ok)
              ? "맞춤값을 각 기기에 넣었습니다. 아직 어긋나면 각자 ±5 로 고치세요."
              : "두 대 이상 잡혀야 맞출 수 있습니다. 이어폰을 마이크에 더 가까이 대고 볼륨을 올려 다시 재 보세요."}
          </div>
        </div>
      )}
    </div>
  );
}
