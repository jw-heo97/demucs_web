import { useEffect, useMemo, useRef, useState } from "react";
import { useAudioEngine } from "../hooks/useAudioEngine";
import { useConductor } from "../hooks/useConductor";
import { useRoom } from "../hooks/useRoom";
import { audioCtx, metroOut, scheduleClick } from "../lib/audioCtx";
import { confirmBox } from "../lib/dialog";
import { endOf, keepAwake, playChirp, slotsOf } from "../lib/micCalib";
import { segmentAt, type RoomLoop, type RoomPlay, type Transport } from "../lib/ensemble";
import { atSongStart, barsFromMap, countInLead } from "../lib/songmap";
import type { Job } from "../types";
import type { Conduct, MixerControl } from "./Mixer";
import { MicCalib } from "./MicCalib";
import { PlayView } from "./PlayView";
import { SongPicker } from "./SongPicker";

const LS_TRIM = "ensemble.trimMs";
const TRIM_LIMIT = 800;
const nameOf = (j: Job) => j.folder ?? j.title_override ?? j.title ?? j.url;
const IDLE: Transport = { song: null, pos: 0, rate: 1, loop: null, count: 4, play: null };

/**
 * 합주 — 여러 기기가 같은 곡을 같은 순간에 재생한다 (한 방에서 각자 이어폰).
 * 방은 하나. 연 사람만 곡·재생·이동·속도·반복·음소거·솔로를 정하고, 볼륨만 각자다.
 */
export function EnsembleTab({
  jobs,
  onChanged,
  pick,
  onPickUsed,
}: {
  jobs: Job[];
  onChanged: () => void;
  /** 재생 탭의 '합주' 로 왔을 때 그 곡 */
  pick: string | null;
  onPickUsed: () => void;
}) {
  const r = useRoom();
  const { room, clock } = r;
  const inRoom = room?.me != null;
  const host = !!room?.isHost && inRoom;
  const t = inRoom ? room!.transport : null;
  const [choosing, setChoosing] = useState(false);
  const [blocked, setBlocked] = useState(false);

  const job = useMemo(() => jobs.find((j) => j.id === t?.song && j.status === "done") ?? null, [jobs, t?.song]);
  const engine = useAudioEngine(job, { carryMix: true });
  const duration = job?.duration || engine.duration || 0;
  const bars = useMemo(() => (job ? barsFromMap((job.songmap as never) ?? null, duration) : []), [job, duration]);
  const mixer = useRef<MixerControl | null>(null);

  const [trim, setTrimState] = useState(() => {
    const n = Number(localStorage.getItem(LS_TRIM));
    return Number.isFinite(n) ? Math.max(-TRIM_LIMIT, Math.min(TRIM_LIMIT, n)) : 0;
  });
  const setTrim = (ms: number) => {
    const n = Math.max(-TRIM_LIMIT, Math.min(TRIM_LIMIT, Math.round(ms) || 0));
    setTrimState(n);
    localStorage.setItem(LS_TRIM, String(n));
  };
  const { out } = useConductor(engine, mixer, clock, t, trim, setBlocked);

  // 곡이 바뀌면 목록을 새로 받고(송 맵이 방장과 같아야 한다) 바로 받아 풀어 둔다
  useEffect(() => {
    if (t?.song) onChanged();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [t?.song]);
  const prepare = engine.prepare;
  const { state: cacheState, pct } = engine.cache;
  useEffect(() => {
    if (job && engine.loadedId === job.id && (cacheState === "none" || cacheState === "cached")) void prepare();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [job?.id, engine.loadedId, cacheState]);

  // 멈춰 있을 때의 위치·속도·반복을 방에 맞춘다
  const { seek, setRate, setLoop } = engine;
  const playing = !!t?.play;
  useEffect(() => {
    if (t && !t.play && engine.loadedId === t.song) seek(t.pos);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [t?.pos, playing, engine.loadedId, engine.ready]);
  useEffect(() => {
    if (t && !t.play) setRate(t.rate);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [t?.rate, playing, setRate]);
  useEffect(() => setLoop(t?.loop ?? null), [t?.loop?.start, t?.loop?.end, setLoop]); // eslint-disable-line react-hooks/exhaustive-deps

  // 음소거·솔로는 방의 것을 그대로 쓴다 (곡이 바뀌어 트랙을 새로 불러와도 다시 맞춘다)
  const mix = inRoom ? room!.mix : null;
  const { setMix, tracks } = engine;
  useEffect(() => {
    if (mix) setMix(mix.muted, mix.solo);
  }, [mix, tracks, setMix]);

  // 다른 사람이 볼 내 상태. 시계가 흔들릴 때마다 보내지 않게 왕복 시간은 20ms 단위로
  const [rtt, setRtt] = useState(0);
  useEffect(() => {
    const id = window.setInterval(() => setRtt(clock.rtt), 2000);
    return () => window.clearInterval(id);
  }, [clock]);
  const status = r.status;
  const shownPct = engine.ready ? 100 : engine.preparing ? 90 : Math.floor((pct * 0.9) / 10) * 10;
  const rttStep = Math.ceil(rtt / 20) * 20;
  useEffect(() => {
    if (inRoom) status({ song: job?.id ?? null, ready: engine.ready, pct: shownPct, rtt: rttStep, trim });
  }, [inRoom, r.online, job?.id, engine.ready, shownPct, rttStep, trim, status]);

  // 합주하는 동안 화면이 꺼지지 않게 — 아이패드는 화면이 잠기면 소리도 멈춘다
  useEffect(() => {
    if (!inRoom) return;
    let lock: WakeLockSentinel | null = null;
    let alive = true;
    const get = () =>
      document.visibilityState === "visible" &&
      navigator.wakeLock?.request("screen").then(
        (l) => (alive ? (lock = l) : void l.release()),
        () => {},
      );
    void get();
    document.addEventListener("visibilitychange", get);
    return () => {
      alive = false;
      document.removeEventListener("visibilitychange", get);
      void lock?.release();
    };
  }, [inRoom]);

  // ---------------- 방장의 조작 ----------------
  const cur = t ?? IDLE;
  /** 신호가 모두에게 닿을 여유(ms): 가장 느린 기기의 왕복까지 */
  const margin = () => Math.min(1500, 300 + 1.5 * Math.max(0, ...(room?.members ?? []).map((m) => m.rtt)));
  /** pos 부터 모두 같이 시작 */
  const playFrom = (base: Transport, pos: number, clicks: number): RoomPlay | null => {
    const now = clock.now();
    if (now === null || !job) return null;
    const lead = (at: number, n: number) => countInLead(bars, at, n, base.rate);
    return {
      at: now + margin() + lead(pos, clicks) * 1000,
      pos,
      dur: duration,
      clicks,
      lead: base.loop ? lead(base.loop.start, base.count) : 0,
    };
  };
  /** 재생을 끊지 않고 상태만 바꾼다: 지금 자리에서 이어지는 play 를 새 상태로 다시 쓴다 */
  const change = (patch: Partial<Transport>) => {
    const next = { ...cur, ...patch };
    const now = clock.now();
    const seg = now !== null ? segmentAt(cur, now) : null;
    if (!cur.play || !seg || now === null) return r.set({ ...next, play: null });
    const lead = next.loop ? countInLead(bars, next.loop.start, next.count, next.rate) : 0;
    // 예비박·쉬는 중이면 그 시작부터 다시 센다
    if (seg.at > now) return r.set({ ...next, play: playFrom(next, seg.pos, seg.clicks) });
    if (next.rate === cur.rate)
      return r.set({ ...next, play: { ...cur.play, at: now, pos: seg.pos + ((now - seg.at) / 1000) * cur.rate, clicks: 0, lead } });
    // 속도는 조금 뒤의 한 순간에 모두 같이 바꾼다
    const at = now + margin();
    const pos = seg.pos + ((at - seg.at) / 1000) * cur.rate;
    if (pos >= (cur.loop?.end ?? duration)) return r.set({ ...next, play: playFrom(next, next.loop?.start ?? 0, next.count) });
    r.set({ ...next, play: { ...cur.play, at, pos, clicks: 0, lead } });
  };
  const stop = (pos: number) => r.set({ ...cur, pos, play: null });

  // 곡이 끝나면 처음으로 (방의 시계로 본다 — 내 재생기가 준비 안 됐어도 끝은 온다)
  const finish = useRef(() => {});
  finish.current = () => {
    const now = clock.now();
    if (now !== null && cur.play && !segmentAt(cur, now)) stop(0);
  };
  useEffect(() => {
    if (!host || !playing) return;
    const id = window.setInterval(() => finish.current(), 250);
    return () => window.clearInterval(id);
  }, [host, playing]);

  const conduct: Conduct & { countIn: number; onCountIn: (n: number) => void } = {
    canControl: host,
    countIn: cur.count,
    onCountIn: (n) => change({ count: n }),
    onPlay: ({ force, from }) => {
      if (!host) return;
      if (playing && !force) return stop(engine.time);
      const pos = cur.loop ? cur.loop.start : from ?? engine.time;
      const clicks = cur.loop || force || atSongStart(bars, pos) ? cur.count : 0;
      const play = playFrom(cur, pos, clicks);
      if (play) r.set({ ...cur, play });
    },
  };
  const moveTo = (pos: number) => {
    if (!host) return;
    const p = Math.max(0, Math.min(duration, pos));
    if (!playing) return r.set({ ...cur, pos: p });
    if (cur.loop && p >= cur.loop.end) return r.set({ ...cur, play: playFrom(cur, cur.loop.start, cur.count) });
    r.set({ ...cur, play: playFrom(cur, p, 0) });
  };
  const flip = (which: "muted" | "solo", i: number) => {
    const key = tracks[i]?.key;
    if (host && mix && key) r.flipMix(which, key, !mix[which].includes(key));
  };
  // 화면(PlayView·Mixer)이 쓰는 엔진: 소리는 그대로, 조작만 방으로 보낸다
  const serverNow = clock.now() ?? 0;
  const shared: typeof engine = {
    ...engine,
    playing,
    // 재생 중에 옮기면 모두에게 닿을 때까지 잠깐 옛 자리가 들린다 — 화면은 옮긴 자리를 먼저 보여 준다
    time: t?.play && !t.play.clicks && t.play.at > serverNow ? t.play.pos : engine.time,
    seek: moveTo,
    toggleMute: (i) => flip("muted", i),
    toggleSolo: (i) => flip("solo", i),
    setRate: (v) => {
      if (host) change({ rate: typeof v === "function" ? v(cur.rate) : v });
    },
  };
  const region = t?.loop ?? null;
  const loop = {
    mixer,
    region,
    range: region && { from: region.from, to: region.to, label: region.label },
    clear: () => host && change({ loop: null }),
    setRegion: () => {},
    start: (from: number, to: number, label: string) => {
      const s = bars.find((b) => b.bar === from)?.start;
      const e = bars.find((b) => b.bar === to + 1)?.start ?? duration;
      if (!host || s == null || e - s < 0.3) return;
      const lp: RoomLoop = { from, to, label, start: s, end: e };
      const next = { ...cur, loop: lp };
      r.set({ ...next, play: playing ? playFrom(next, s, cur.count) : null });
    },
  };
  const chooseSong = (id: string) => {
    setChoosing(false);
    r.set({ ...IDLE, count: cur.count, song: id });
  };

  // 재생 탭에서 '합주' 로 왔다: 방이 없으면 열고, 방장이면 그 곡으로
  const { loaded } = r;
  useEffect(() => {
    if (!pick || !loaded) return;
    if (host) {
      if (t?.song !== pick) chooseSong(pick);
      onPickUsed();
    } else if (!room) r.open();
    else onPickUsed(); // 다른 사람이 연 방이 있다 — 참여할지는 직접 고른다
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pick, loaded, host, !room]);

  // ---------------- 맞춤 소리 ----------------
  const [tone, setTone] = useState(false);
  const measuring = !!r.measure;
  const trimRef = useRef(trim);
  trimRef.current = trim;
  useEffect(() => {
    if (!tone || playing || !inRoom || measuring) return;
    const ctx = audioCtx();
    let last = 0;
    const id = window.setInterval(() => {
      const now = clock.now();
      if (now === null || !out.ready) return;
      // 서버 시각의 매 초 — 모든 기기가 같은 순간에 낸다. 0.3초 앞만 걸어 두어 맞춤을 바꾸면 바로 들린다
      const n = Math.ceil((now + 150 + Math.max(0, trimRef.current)) / 1000);
      if (n <= last || n * 1000 - now > 300 + Math.max(0, trimRef.current)) return;
      last = n;
      const when = out.ctxAt(n * 1000 - clock.offset! - trimRef.current);
      scheduleClick(ctx, when, n % 4 === 0 ? 1500 : 1000, metroOut(ctx));
    }, 40);
    return () => window.clearInterval(id);
  }, [tone, playing, inRoom, measuring, clock, out]);

  // ---------------- 마이크로 한번에 맞추기 ----------------
  const [micOpen, setMicOpen] = useState(false);
  const { measure, given, endMeasure } = r;
  const me = room?.me ?? null;
  // 내 차례에 소리를 낸다. 맞춤값은 빼고 낸다 — 지금 값이 얼마든 처음부터 다시 재는 것이다
  useEffect(() => {
    if (!measure) return;
    if (playing || !inRoom) return endMeasure();
    const ctx = audioCtx();
    const quiet = keepAwake(ctx);
    const mine = slotsOf(measure).filter((s) => s.n === me);
    const end = endOf(measure) + 800;
    const id = window.setInterval(() => {
      const now = clock.now();
      if (now === null) return;
      if (now > end) return endMeasure();
      while (mine.length && mine[0].at - now < 400) {
        const s = mine.shift()!;
        const when = out.ready ? out.ctxAt(s.at - clock.offset!) : 0;
        if (when > ctx.currentTime + 0.01) playChirp(ctx, when);
      }
    }, 50);
    return () => {
      window.clearInterval(id);
      quiet();
    };
  }, [measure, playing, inRoom, me, clock, out, endMeasure]);
  useEffect(() => {
    if (given) setTrim(given.ms);
  }, [given]);

  const wake = () => void audioCtx().resume();

  // ---------------- 화면 ----------------
  if (r.replaced)
    return (
      <div className="empty">
        같은 창을 복제해 다른 곳에서 합주를 열었습니다.
        <div className="actions" style={{ justifyContent: "center" }}>
          <button onClick={r.useHere}>여기서 쓰기</button>
        </div>
      </div>
    );
  if (!loaded) return <div className="empty">합주 방에 연결하는 중…</div>;

  if (!inRoom)
    return (
      <div className="panel ens-lobby">
        <h2 style={{ marginTop: 0 }}>합주</h2>
        {room ? (
          <>
            <div>
              <b>{room.hostName}</b> 님이 연 합주 방이 있습니다{" "}
              <span className="meta">{room.members.length ? `· ${room.members.length}대 참여 중` : "· 지금은 비어 있음"}</span>
            </div>
            <div className="actions">
              <button
                onClick={() => {
                  wake();
                  r.join();
                }}
              >
                참여
              </button>
              {!room.members.length && (
                <button
                  className="ghost"
                  onClick={() => {
                    wake();
                    r.open();
                  }}
                >
                  새로 열기
                </button>
              )}
            </div>
          </>
        ) : (
          <>
            <div className="meta">
              여러 기기가 같은 곡을 같은 순간에 재생합니다. 각자 이어폰으로 들으며 같이 연주하세요. 곡·재생·속도·반복·음소거·솔로는 방을 연
              사람이 정하고, 볼륨만 각자 조절합니다.
            </div>
            <div className="actions">
              <button
                onClick={() => {
                  wake();
                  r.open();
                }}
              >
                합주 방 열기
              </button>
            </div>
          </>
        )}
        {r.error && <div className="err">{r.error}</div>}
      </div>
    );

  const waiting = room!.members.filter((m) => t?.song && !(m.ready && m.song === t.song));
  return (
    <div>
      <div className="panel ens-bar">
        <div className="actions" style={{ marginTop: 0 }}>
          <h2 style={{ margin: 0 }}>합주</h2>
          <div className="ens-members">
            {room!.members.map((m) => {
              const ok = !!t?.song && m.ready && m.song === t.song;
              return (
                <span key={m.n} className={`chip${ok ? " ens-ok" : ""}`} title={`왕복 ${m.rtt}ms · 소리 맞춤 ${m.trim}ms`}>
                  {m.n === room!.hostN ? "★ " : ""}
                  {m.name} · {m.device}
                  {m.n === room!.me ? " (나)" : ""}
                  {t?.song ? (ok ? " ✓" : ` ${m.song === t.song ? `${m.pct}%` : "…"}`) : ""}
                </span>
              );
            })}
          </div>
          <span style={{ flex: 1 }} />
          {room!.canTake && <button onClick={r.take}>조작 이어받기</button>}
          {host ? (
            <button
              className="ghost"
              onClick={async () => {
                if (
                  room!.members.length < 2 ||
                  (await confirmBox({ title: "합주 끝내기", message: "방을 닫습니다. 참여한 기기가 모두 멈춥니다.", okText: "끝내기" }))
                )
                  r.close();
              }}
            >
              합주 끝내기
            </button>
          ) : (
            <button className="ghost" onClick={r.leave}>
              나가기
            </button>
          )}
        </div>
        <div className="actions ens-trim">
          <button className={`ghost${tone ? " on" : ""}`} onClick={() => setTone(!tone)} disabled={playing} title="모든 기기가 같은 순간에 1초마다 '삐' 를 냅니다">
            맞춤 소리
          </button>
          {host && (
            <button className={`ghost${micOpen ? " on" : ""}`} onClick={() => setMicOpen(!micOpen)} disabled={playing || measuring}>
              마이크로 한번에 맞추기
            </button>
          )}
          <span className="ens-ms">
          <span className="meta">내 소리</span>
          <button className="ghost" onClick={() => setTrim(trim - 5)} aria-label="내 소리 5ms 늦추기">
            −5
          </button>
          <input type="number" inputMode="numeric" value={trim} onChange={(e) => setTrim(Number(e.target.value))} aria-label="내 소리 맞춤(ms)" />
          <button className="ghost" onClick={() => setTrim(trim + 5)} aria-label="내 소리 5ms 앞당기기">
            +5
          </button>
          </span>
          <span className="meta">ms · 내 소리가 늦게 들리면 +, 빠르면 − (이 기기에 기억)</span>
        </div>
        {tone && !playing && (
          <div className="meta">
            두 기기에서 맞춤 소리를 켜고, 한쪽 귀에는 기준 기기(방장), 다른 쪽 귀에는 내 기기의 이어폰을 꽂아 두 소리가 하나로 들릴 때까지 맞추세요.
          </div>
        )}
        {host && micOpen && !playing && (
          <MicCalib
            members={room!.members}
            clock={clock}
            measure={measure}
            onStart={r.startMeasure}
            onTrims={r.sendTrims}
            onClose={() => setMicOpen(false)}
          />
        )}
        {!host && measuring && <div className="updatebar">맞추는 중입니다 — 내 이어폰을 방장 기기의 마이크에 대 주세요.</div>}
        {!host && !measuring && given && given.ms === trim && <div className="meta">방장이 마이크로 맞춘 값입니다.</div>}
        {blocked && (
          <div className="updatebar">
            이 기기의 소리가 꺼져 있습니다.
            <button onClick={wake}>소리 켜기</button>
          </div>
        )}
        {!r.online && <div className="err">서버와 연결이 끊겼습니다. 재생은 이어지고, 다시 연결하는 중입니다.</div>}
        {r.online && r.error && <div className="err">{r.error}</div>}
        {room!.hostAway && <div className="meta">방을 연 {room!.hostName} 님이 자리를 비웠습니다{room!.canTake ? " — 조작을 이어받을 수 있습니다" : ""}.</div>}
        {host && t?.song && waiting.length > 0 && (
          <div className="meta">아직 준비 중: {waiting.map((m) => `${m.name}(${m.device})`).join(", ")} — 먼저 시작하면 준비되는 대로 중간부터 합류합니다.</div>
        )}
      </div>

      {host && (choosing || !t?.song) ? (
        <>
          {t?.song && (
            <div className="actions">
              <button className="ghost" onClick={() => setChoosing(false)}>
                ← 돌아가기
              </button>
            </div>
          )}
          <SongPicker jobs={jobs} title="합주할 곡" onPick={chooseSong} />
        </>
      ) : !t?.song ? (
        <div className="empty">방장이 곡을 고르기를 기다리는 중…</div>
      ) : !job ? (
        <div className="empty">이 곡을 볼 수 없습니다. 관리자에게 보관함에서 곡을 공유해 달라고 하세요.</div>
      ) : (
        <PlayView
          job={job}
          engine={shared}
          bars={bars}
          duration={duration}
          loop={loop}
          onChanged={onChanged}
          conduct={conduct}
          header={
            <div className="actions" style={{ marginTop: 0, marginBottom: 10 }}>
              {host && (
                <button className="ghost" onClick={() => setChoosing(true)}>
                  곡 바꾸기
                </button>
              )}
              <h2 style={{ margin: 0, flex: 1, minWidth: 0 }} className="job-title" title={nameOf(job)}>
                {nameOf(job)}
              </h2>
            </div>
          }
        />
      )}
    </div>
  );
}
