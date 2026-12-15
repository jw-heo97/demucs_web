import { useCallback, useEffect, useRef, useState } from "react";
import { audioCtx } from "../lib/audioCtx";
import { DrumKit, hitsOf, loadDrums, warmDrums } from "../lib/drumSynth";
import { TPQ, measureTicks, type Lane, type NMeasure } from "../lib/notation";
import { joinEngines, type useAudioEngine } from "./useAudioEngine";

/** 이만큼 앞까지 소리를 걸어 둔다(초). 짧아야 칸을 고친 게 바로 들린다 */
const AHEAD = 0.12;

/**
 * 악보 칸을 드럼 소리로 미리 듣기. 고른 마디들을 되풀이하고, 도는 동안 칸을 고치면 바로 다음 타격부터 바뀐다.
 * 곡을 재생하면 멈추고, 이걸 켜면 곡이 멈춘다 (한 번에 한 곳에서만 소리).
 *
 * song 을 주면 곡에서 드럼만 끄고 같이 튼다 — 소리 시각은 곡 재생기의 시계에서 구하므로 어긋나지 않는다.
 */
export function useDrumPreview(opts: {
  /** 되풀이할 마디들과 마디마다의 ♩ 빠르기 */
  measures: NMeasure[];
  bpm: (i: number) => number;
  /** 편집 중인가 — 이때 드럼 소리를 받아 둔다 */
  active: boolean;
  /** 빠르기 배수 (0.5 = 절반) */
  speed: number;
  /** 곡과 같이: 재생 엔진과 마디마다의 곡 위치(초) */
  song: { engine: ReturnType<typeof useAudioEngine>; startOf: (i: number) => number } | null;
  /** 빌려 쓴 곡 속도를 되돌린다 */
  releaseRate: (r: number) => void;
  /** 지금 소리 나는 자리: 몇 번째 마디의 몇 틱 (멈추면 null) */
  onTick: (at: { i: number; tick: number } | null) => void;
}) {
  const live = useRef(opts);
  live.current = opts;
  const [playing, setPlaying] = useState(false);
  /** 곡을 받거나 푸는 중 (곡과 같이 들을 때) */
  const [waiting, setWaiting] = useState(false);
  const [err, setErr] = useState("");
  // again: 바로 다시 시작할 때 (빌려 쓰는 곡의 속도를 되돌리지 않는다)
  const stopRef = useRef<((again?: boolean) => void) | null>(null);
  /** 빌려 쓰기 전의 곡 속도 */
  const songRate = useRef<number | null>(null);
  const stop = useCallback(() => stopRef.current?.(), []);

  const startSong = useCallback(async (song: NonNullable<typeof opts.song>) => {
    const ctx = audioCtx();
    const engine = () => live.current.song?.engine ?? song.engine;
    const { setHush, setRate, playAt, pause } = song.engine;
    let alive = true;
    let timer = 0;
    let turn = 0;
    let raf = 0;
    let kit: DrumKit | null = null;
    /** 다른 것이 곡을 가져갔으면(다른 자리로 이동·일시정지) 곡은 건드리지 않고 물러난다 */
    let taken = false;
    songRate.current ??= song.engine.rate;
    stopRef.current = (again) => {
      stopRef.current = null;
      alive = false;
      window.clearInterval(timer);
      window.clearTimeout(turn);
      cancelAnimationFrame(raf);
      kit?.stop();
      if (kit && !taken) pause();
      setHush(null);
      if (!again) {
        if (songRate.current != null) setRate(songRate.current);
        songRate.current = null;
      }
      live.current.onTick(null);
      setPlaying(false);
      setWaiting(false);
    };
    setPlaying(true);
    setWaiting(true);
    pause();
    const { speed } = live.current;
    setHush("drums");
    setRate(speed);
    const ok = await song.engine.prepare().catch(() => false);
    if (!alive) return;
    const tp = engine().transport();
    if (!ok || !tp) {
      setErr("곡을 준비하지 못했습니다. 잠시 뒤 다시 눌러 주세요.");
      stopRef.current?.();
      return;
    }
    tp.playbackRate = speed;
    const drums = engine().tracks.findIndex((t) => t.key === "drums");
    // 악보 드럼은 믹서의 드럼 볼륨을 따른다 (처음 값 50% 가 기준)
    kit = new DrumKit(ctx, (engine().vol[drums] ?? 0.5) / 0.5);
    const at = (i: number) => (live.current.song ?? song).startOf(i);
    const tickSec = (i: number) => 60 / live.current.bpm(i) / TPQ;
    const from = at(0);
    const endOf = () => {
      const { measures } = live.current;
      const k = measures.length - 1;
      return Math.min(at(k) + measureTicks(measures[k]) * tickSec(k), tp.duration - 0.01);
    };
    const begin = (when: number) => {
      done = last = from - 0.001;
      playAt(from, when);
    };
    /** 여기까지 소리를 걸었다 (곡 위치, 초) */
    let done = from;
    let last = from;
    const step = () => {
      const { measures } = live.current;
      const now = ctx.currentTime;
      const pos = tp.songAt(now);
      const end = measures.length ? endOf() : 0;
      if (!measures.length || tp.paused || engine().transport() !== tp || pos < from - 1 || pos > end + 0.5) {
        taken = true;
        stopRef.current?.();
        return;
      }
      const rate = tp.playbackRate;
      if (pos < last - 0.3 || pos > last + 1.5) done = pos; // 마디 안에서 자리를 옮겼다
      last = pos;
      const to = Math.min(end, pos + AHEAD * rate);
      if (to > done) {
        measures.forEach((m, i) => {
          const t = at(i);
          const q = tickSec(i);
          if (t >= to || t + measureTicks(m) * q <= done) return;
          for (const h of hitsOf(m)) {
            const s = t + h.tick * q;
            if (s >= done && s < to && s > pos - 0.02) kit!.play(h.lane, h.sym, now + Math.max(0, s - pos) / rate, (h.len * q) / rate);
          }
        });
        done = to;
      }
      // 끝에 닿기 직전에 처음으로 — 시작 시각은 끝나는 시각 그대로라 박이 이어진다
      const left = (end - pos) / rate;
      if (left < 0.09 && !turn)
        turn = window.setTimeout(() => {
          turn = 0;
          if (!alive || tp.paused) return;
          begin(ctx.currentTime + (endOf() - tp.songAt(ctx.currentTime)) / tp.playbackRate);
          step();
        }, Math.max(0, left - 0.025) * 1000);
    };
    const draw = () => {
      const pos = tp.songAt(ctx.currentTime);
      const { measures } = live.current;
      for (let i = measures.length - 1; i >= 0; i--)
        if (pos >= at(i)) {
          live.current.onTick({ i, tick: (pos - at(i)) / tickSec(i) });
          break;
        }
      raf = requestAnimationFrame(draw);
    };
    setWaiting(false);
    begin(ctx.currentTime + 0.12);
    timer = window.setInterval(step, 30);
    step();
    draw();
  }, []);

  const start = useCallback(() => {
    stopRef.current?.(true);
    setErr("");
    const ctx = audioCtx();
    void ctx.resume();
    warmDrums(ctx);
    if (live.current.song) {
      void startSong(live.current.song);
      return;
    }
    if (songRate.current != null) {
      // 곡과 같이 듣다가 드럼만으로 바꿨다
      live.current.releaseRate(songRate.current);
      songRate.current = null;
    }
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
        const { measures, bpm, speed } = live.current;
        if (!measures.length) return;
        if (i >= measures.length) i = 0;
        const m = measures[i];
        const q = 60 / (bpm(i) * speed) / TPQ; // 틱 하나(초)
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
  }, [startSong]);

  useEffect(() => () => stopRef.current?.(), []);
  useEffect(() => {
    if (opts.active) void loadDrums();
  }, [opts.active]);

  /** 칸 하나만 들어 보기 */
  const single = useRef<DrumKit | null>(null);
  const hit = useCallback((lane: Lane, sym: string) => {
    const ctx = audioCtx();
    void ctx.resume();
    (single.current ??= new DrumKit(ctx)).play(lane, sym, ctx.currentTime + 0.01);
  }, []);

  return { playing, waiting, err, start, stop, hit };
}
