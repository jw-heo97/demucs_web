import { useCallback, useEffect, useRef, useState } from "react";
import { audioCtx } from "../lib/audioCtx";
import { DrumKit, hitsOf, warmDrums } from "../lib/drumSynth";
import { TPQ, measureTicks, type Lane, type NMeasure } from "../lib/notation";
import { joinEngines } from "./useAudioEngine";

/** 이만큼 앞까지 소리를 걸어 둔다(초). 짧아야 칸을 고친 게 바로 들린다 */
const AHEAD = 0.12;

/**
 * 악보 칸을 드럼 소리로 미리 듣기. 고른 마디들을 되풀이하고, 도는 동안 칸을 고치면 바로 다음 타격부터 바뀐다.
 * 곡을 재생하면 멈추고, 이걸 켜면 곡이 멈춘다 (한 번에 한 곳에서만 소리).
 */
export function useDrumPreview(opts: {
  /** 되풀이할 마디들과 마디마다의 ♩ 빠르기 */
  measures: NMeasure[];
  bpm: (i: number) => number;
  /** 지금 소리 나는 자리: 몇 번째 마디의 몇 틱 (멈추면 null) */
  onTick: (at: { i: number; tick: number } | null) => void;
}) {
  const live = useRef(opts);
  live.current = opts;
  const [playing, setPlaying] = useState(false);
  const stopRef = useRef<(() => void) | null>(null);
  const stop = useCallback(() => stopRef.current?.(), []);

  const start = useCallback(() => {
    stopRef.current?.();
    const ctx = audioCtx();
    void ctx.resume();
    warmDrums(ctx);
    const kit = new DrumKit(ctx);
    // 마디의 시작(초)과 어디까지 걸었나(틱)
    let i = 0;
    let t0 = ctx.currentTime + 0.1;
    let done = 0;
    /** 화면 표시용: 걸어 둔 마디들의 시작 시각 */
    const spans: { i: number; t0: number; q: number; end: number }[] = [];
    const step = () => {
      const until = ctx.currentTime + AHEAD;
      for (let guard = 0; guard < 64; guard++) {
        const { measures, bpm } = live.current;
        if (!measures.length) return;
        if (i >= measures.length) i = 0;
        const m = measures[i];
        const q = 60 / bpm(i) / TPQ; // 틱 하나(초)
        const M = measureTicks(m);
        const to = Math.min(M, (until - t0) / q);
        if (to <= done) return;
        if (done === 0) {
          spans.push({ i, t0, q, end: t0 + M * q });
          if (spans.length > 4) spans.shift();
        }
        for (const h of hitsOf(m)) {
          if (h.tick < done || h.tick >= to) continue;
          const at = t0 + h.tick * q;
          // 탭이 뒤로 가 타이머가 늦었으면 지난 소리는 건너뛴다
          if (at >= ctx.currentTime - 0.01) kit.play(h.lane, h.sym, at, h.len * q);
        }
        done = to;
        if (to < M) return;
        t0 += M * q;
        i += 1;
        done = 0;
      }
    };
    const timer = window.setInterval(step, 30);
    let raf = 0;
    const draw = () => {
      const now = ctx.currentTime;
      const s = spans.find((x) => now >= x.t0 && now < x.end);
      if (s) live.current.onTick({ i: s.i, tick: (now - s.t0) / s.q });
      raf = requestAnimationFrame(draw);
    };
    const leave = joinEngines(() => stopRef.current?.());
    stopRef.current = () => {
      stopRef.current = null;
      window.clearInterval(timer);
      cancelAnimationFrame(raf);
      kit.stop();
      leave();
      live.current.onTick(null);
      setPlaying(false);
    };
    step();
    draw();
    setPlaying(true);
  }, []);

  useEffect(() => () => stopRef.current?.(), []);

  /** 칸 하나만 들어 보기 */
  const single = useRef<DrumKit | null>(null);
  const hit = useCallback((lane: Lane, sym: string) => {
    const ctx = audioCtx();
    void ctx.resume();
    (single.current ??= new DrumKit(ctx)).play(lane, sym, ctx.currentTime + 0.01);
  }, []);

  return { playing, start, stop, hit };
}
