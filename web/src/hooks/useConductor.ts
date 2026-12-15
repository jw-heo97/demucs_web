import { useEffect, useRef, type RefObject } from "react";
import type { MixerControl } from "../components/Mixer";
import { audioCtx } from "../lib/audioCtx";
import type { BufferTransport } from "../lib/bufferTransport";
import { OutputClock, segmentAt, type ServerClock, type Transport } from "../lib/ensemble";
import type { useAudioEngine } from "./useAudioEngine";

/** 이보다 어긋나면 옮긴다(초). 재는 값 자체가 1~2ms 흔들려서 더 줄이면 쓸데없이 자주 옮긴다 */
const TOLERANCE = 0.004;
/** 이보다 크면 조금씩 옮기지 않고 그 자리에서 다시 시작한다 */
const RESTART = 0.08;

const mid = (a: number[]) => [...a].sort((x, y) => x - y)[a.length >> 1];

/**
 * 방의 상태대로 이 기기의 재생기를 움직인다. 50ms 마다:
 *  - 지금 나와야 할 바퀴(segmentAt)를 아직 안 걸었으면 AudioContext 시각으로 바꿔 건다. 이미 지난 시각이면
 *    그만큼 뒤에서 합류한다.
 *  - 재생 중이면 '지금 들려야 할 자리' 와 비교해 벌어진 만큼 옮긴다 — 기기마다 오디오 시계의 빠르기가
 *    조금씩 달라서(수십 ppm) 그냥 두면 5분 곡에서 십몇 ms 벌어진다.
 */
export function useConductor(
  engine: ReturnType<typeof useAudioEngine>,
  mixer: RefObject<MixerControl | null>,
  clock: ServerClock,
  transport: Transport | null,
  trimMs: number,
  onBlocked: (blocked: boolean) => void,
) {
  const out = useRef(new OutputClock()).current;
  const live = useRef({ engine, transport, trimMs, onBlocked });
  live.current = { engine, transport, trimMs, onBlocked };
  /** 개발자 도구에서 볼 값: 마지막으로 잰 어긋남(ms)과 옮긴 횟수 */
  const stats = useRef({ err: 0, shifts: 0, restarts: 0 });

  useEffect(() => {
    let on: { key: string; tp: BufferTransport } | null = null;
    let errs: number[] = [];
    let lastErr = 0;
    let trim = live.current.trimMs;
    const ctx = audioCtx();
    Object.assign(globalThis, { __ensemble: { stats: stats.current, clock, out, state: () => live.current.transport } });

    const tick = () => {
      const { engine: en, transport: t, trimMs: tm, onBlocked: blocked } = live.current;
      blocked(ctx.state !== "running");
      out.sample(ctx);
      const now = clock.now();
      const tp = en.transport();
      const mx = mixer.current;
      if (now === null || !mx) return;
      const seg = t && segmentAt(t, now);
      if (!t || !seg) {
        if (on) {
          mx.halt();
          if (t) en.seek(t.pos);
          on = null;
        }
        return;
      }
      if (!tp || !out.ready || en.loadedId !== t.song) return;
      const p = t.play!;
      const key = `${p.at}:${p.pos}:${t.rate}:${seg.k}`;
      /** 이 기기에서 바퀴의 시작이 들릴 컨텍스트 시각 (내 소리가 늦는 기기는 그만큼 먼저 낸다) */
      const when = out.ctxAt(seg.at - clock.offset! - tm);
      const c = ctx.currentTime;

      if (on?.tp !== tp) on = null;
      // 다른 탭의 재생이 멈추게 했거나 해서 혼자 멈춰 있으면 다시 건다 (바퀴 끝에서 스스로 멈춘 것은 빼고)
      if (on?.key === key && tp.paused && !tp.ended && now < seg.end - 300) on = null;
      if (on?.key !== key) {
        const wait = when - c;
        if (on && !tp.paused) {
          // 같은 줄 위의 변화(반복 해제 등)면 끊지 않고 그대로 이어 간다
          if (tp.playbackRate === t.rate && Math.abs(tp.songAt(c) - (seg.pos + (c - when) * t.rate)) < 0.03) {
            on = { key, tp };
            errs = [];
            return;
          }
          // 재생 중의 이동·속도 변경: 옛 소리를 직전까지 낸다
          if (!seg.clicks && wait > 0.08) return;
        }
        tp.playbackRate = t.rate;
        en.setRate(t.rate);
        if (wait > 0.02) mx.schedule(seg.pos, when, seg.clicks, t.rate);
        else {
          const at = c + 0.12;
          mx.schedule(seg.pos + (at - when) * t.rate, at, 0, t.rate);
        }
        on = { key, tp };
        errs = [];
        return;
      }

      if (tm !== trim) {
        trim = tm;
        errs = [];
      }
      if (c < when + 0.5 || tp.paused || performance.now() - lastErr < 150) return;
      lastErr = performance.now();
      errs.push((tp.songAt(c) - seg.pos) / t.rate - (c - when));
      if (errs.length < 7) return;
      const e = mid(errs);
      errs = [];
      stats.current.err = e * 1000;
      if (Math.abs(e) > RESTART) {
        stats.current.restarts++;
        on = null;
      } else if (Math.abs(e) > TOLERANCE) {
        stats.current.shifts++;
        tp.shift(-e * t.rate);
      }
    };
    const id = window.setInterval(tick, 50);
    return () => window.clearInterval(id);
  }, [clock, mixer, out]);

  return { out, stats };
}
