/**
 * 악보 편집에서 미리 듣는 드럼 소리. 실제 드럼 녹음(CC0, assets/drums)을 쓰고, 아직 못 받았거나
 * 못 풀면 여기서 계산해 만든 소리를 쓴다. 둘 다 버퍼로 들고 있다가 예약해서 튼다.
 */
import { metroOut } from "./audioCtx";
import { FEET, beatTicks, measureTicks, stepTicks, type Lane, type NMeasure } from "./notation";

type Kind = Lane | "hho";

interface Spec {
  /** 길이(초) */
  len: number;
  /** 최종 크기 */
  vol: number;
  wave: (t: number, noise: () => number) => number;
  /** 저음을 깎는 정도 (심벌류의 '칙'): 이 주파수 아래를 줄인다 */
  hp?: number;
  /** 맨 위 고음을 무디게 — 잡음 그대로는 실제 심벌보다 얇고 날카롭다 */
  lp?: number;
}

const sin = (f: number, t: number) => Math.sin(2 * Math.PI * f * t);
const sq = (f: number, t: number) => (sin(f, t) > 0 ? 1 : -1);
/** f1 에서 f0 으로 k(초) 만에 떨어지는 음높이의 사인파 — 북 */
const drop = (f0: number, f1: number, k: number, t: number) =>
  Math.sin(2 * Math.PI * (f0 * t + (f1 - f0) * k * (1 - Math.exp(-t / k))));
/** 서로 안 맞는 높은 음 여섯 개를 겹친 쇳소리 */
const metal = (t: number, base: number) => [2, 3, 4.16, 5.43, 6.79, 8.21].reduce((s, r) => s + sq(base * r, t), 0) / 6;
const cym = (base: number, decay: number, vol: number, len: number, hp = 5000): Spec => ({
  len,
  vol,
  hp,
  lp: 6000,
  wave: (t, n) => (metal(t, base) * 0.6 + n() * 0.7) * Math.exp(-t / decay),
});
const tom = (f: number): Spec => ({
  len: 0.6,
  vol: 0.75,
  wave: (t, n) => drop(f, f * 1.6, 0.04, t) * Math.exp(-t / 0.17) + n() * 0.12 * Math.exp(-t / 0.015),
});

const SPEC: Record<Kind, Spec> = {
  bd: { len: 0.45, vol: 0.95, wave: (t, n) => drop(50, 190, 0.028, t) * Math.exp(-t / 0.13) + n() * 0.25 * Math.exp(-t / 0.004) },
  sn: {
    len: 0.35,
    vol: 0.75,
    wave: (t, n) => (sin(185, t) * 0.5 + sin(330, t) * 0.3) * Math.exp(-t / 0.06) + n() * 0.7 * Math.exp(-t / 0.085),
    hp: 150,
  },
  rim: { len: 0.1, vol: 0.6, wave: (t, n) => (sin(1700, t) + sin(820, t) * 0.6) * Math.exp(-t / 0.012) + n() * 0.2 * Math.exp(-t / 0.004) },
  t1: tom(190),
  t2: tom(140),
  ft: tom(88),
  hh: cym(420, 0.028, 0.42, 0.16, 7000),
  hho: cym(420, 0.3, 0.42, 1.2, 7000),
  hhp: cym(380, 0.018, 0.3, 0.1, 5000),
  cr: cym(330, 0.55, 0.55, 2.2, 3500),
  cr2: cym(400, 0.5, 0.55, 2.0, 4000),
  spl: cym(470, 0.16, 0.5, 0.8, 5000),
  chn: cym(260, 0.38, 0.55, 1.6, 2200),
  rd: { len: 1.4, vol: 0.4, hp: 3000, lp: 6000, wave: (t, n) => (metal(t, 480) * 0.35 + n() * 0.15) * Math.exp(-t / 0.4) + metal(t, 620) * 0.6 * Math.exp(-t / 0.02) },
  rb: { len: 1.2, vol: 0.5, hp: 600, wave: (t) => (sin(1080, t) + sin(1620, t) * 0.6 + sin(2710, t) * 0.4) * 0.5 * Math.exp(-t / 0.3) },
  cb: { len: 0.35, vol: 0.45, hp: 400, wave: (t) => (sq(562, t) + sq(845, t)) * 0.5 * Math.exp(-t / 0.07) },
};

const buffers = new WeakMap<BaseAudioContext, Map<Kind, AudioBuffer>>();

function bufferOf(ctx: BaseAudioContext, kind: Kind): AudioBuffer {
  let m = buffers.get(ctx);
  if (!m) buffers.set(ctx, (m = new Map()));
  let b = m.get(kind);
  if (b) return b;
  const s = SPEC[kind];
  const sr = ctx.sampleRate;
  const n = Math.round(s.len * sr);
  b = ctx.createBuffer(1, n, sr);
  const a = b.getChannelData(0);
  // 매번 같은 잡음 (들을 때마다 소리가 달라지지 않게)
  let seed = 12345;
  const noise = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x3fffffff - 1;
  };
  // 한 번 깎는 것으로는 무뎌서 두 번 지나간다
  const k = s.hp ? Math.exp((-2 * Math.PI * s.hp) / sr) : 0;
  const l = s.lp ? 1 - Math.exp((-2 * Math.PI * s.lp) / sr) : 1;
  let z1 = 0, z2 = 0;
  let x1 = 0, y1 = 0, x2 = 0, y2 = 0;
  let peak = 0;
  for (let i = 0; i < n; i++) {
    let v = s.wave(i / sr, noise);
    if (s.hp) {
      const y = k * (y1 + v - x1);
      x1 = v;
      y1 = y;
      const z = k * (y2 + y - x2);
      x2 = y;
      y2 = z;
      v = z;
    }
    if (s.lp) {
      z1 += l * (v - z1);
      z2 += l * (z1 - z2);
      v = z2;
    }
    // 끝이 툭 끊기지 않게 마지막 10ms 를 줄인다
    a[i] = v * Math.min(1, (n - i) / (0.01 * sr));
    peak = Math.max(peak, Math.abs(a[i]));
  }
  if (peak) for (let i = 0; i < n; i++) a[i] = (a[i] / peak) * s.vol;
  m.set(kind, b);
  return b;
}

// ---------------- 녹음된 소리 ----------------

const FILES = import.meta.glob("../assets/drums/*.flac", { eager: true, query: "?url", import: "default" }) as Record<string, string>;

/** 악기 → 녹음 (g 여리게, a 세게 — 없으면 보통 녹음을 크기만 바꿔 쓴다). rate 는 음높이 */
const RECORDED: Record<Kind, { x: string; g?: string; a?: string; rate?: number }> = {
  bd: { x: "kick", g: "kick_g" },
  sn: { x: "snare", g: "snare_g", a: "snare_a" },
  rim: { x: "rim" },
  t1: { x: "tom_hi" },
  // 녹음에 탐이 둘뿐이라 가운데 탐은 높은 탐을 낮춰 쓴다
  t2: { x: "tom_hi", rate: 0.8 },
  ft: { x: "tom_lo" },
  hh: { x: "hat", g: "hat_g", a: "hat_a" },
  hho: { x: "hat_open" },
  hhp: { x: "hat_foot" },
  cr: { x: "crash" },
  cr2: { x: "crash2", rate: 1.12 },
  spl: { x: "splash" },
  chn: { x: "china" },
  rd: { x: "ride" },
  rb: { x: "bell" },
  cb: { x: "cowbell" },
};

const recorded = new Map<string, AudioBuffer>();
let loading: Promise<void> | null = null;

/** 녹음을 받아 푼다 (약 1MB, 한 번). 실패한 것은 다음에 부를 때 다시 받는다 */
export function loadDrums(): Promise<void> {
  if (loading) return loading;
  // 풀기만 하는 컨텍스트 — 화면을 누르기 전에도 되고, 버퍼는 어느 컨텍스트에서나 쓸 수 있다
  const ctx = new OfflineAudioContext(1, 1, 44100);
  loading = Promise.all(
    Object.entries(FILES).map(async ([path, url]) => {
      const name = path.split("/").pop()!.replace(".flac", "");
      if (recorded.has(name)) return;
      const r = await fetch(url);
      if (!r.ok) throw new Error(`${name}: ${r.status}`);
      recorded.set(name, await ctx.decodeAudioData(await r.arrayBuffer()));
    }),
  ).then(
    () => undefined,
    () => {
      loading = null; // 못 받은 악기는 만든 소리로 — 다음에 다시 시도
    },
  );
  return loading;
}

/** 첫 소리가 늦지 않게 미리 만들어 둔다 */
export const warmDrums = (ctx: BaseAudioContext) => (Object.keys(SPEC) as Kind[]).forEach((k) => bufferOf(ctx, k));

/** 드럼 한 벌. 예약한 소리를 들고 있다가 한꺼번에 멈출 수 있고, 하이햇을 닫으면 열린 소리를 끊는다. */
export class DrumKit {
  private out: GainNode;
  private open: { g: GainNode; at: number } | null = null;

  constructor(private ctx: BaseAudioContext, vol = 1) {
    this.out = ctx.createGain();
    this.out.gain.value = 0.8 * vol;
    this.out.connect(metroOut(ctx));
  }

  private hit(kind: Kind, when: number, vel: number) {
    const s = this.ctx.createBufferSource();
    const r = RECORDED[kind];
    const rec = recorded.get((vel < 0.4 ? r.g : vel > 0.9 ? r.a : undefined) ?? r.x);
    s.buffer = rec ?? bufferOf(this.ctx, kind);
    if (rec && r.rate) s.playbackRate.value = r.rate;
    const g = this.ctx.createGain();
    // 녹음은 꼭대기를 낮게 맞춰 두어 만든 소리보다 작다
    g.gain.value = rec ? vel * 1.3 : vel;
    s.connect(g).connect(this.out);
    s.start(when);
    if (kind === "hh" || kind === "hho" || kind === "hhp") {
      if (this.open && this.open.at < when) {
        this.open.g.gain.setValueAtTime(this.open.g.gain.value, when);
        this.open.g.gain.linearRampToValueAtTime(0, when + 0.012);
      }
      this.open = kind === "hho" ? { g, at: when } : null;
    }
  }

  /** 칸 하나: 기호대로 친다. len = 다음 타격까지(초) — 사선(더블 스트로크)과 버즈를 이 안에서 쪼갠다 */
  play(lane: Lane, sym: string, when: number, len = 0.25) {
    const kind: Kind = lane === "hh" && (sym === "o" || sym === "c") ? "hho" : lane;
    const vel = sym === ">" ? 1 : sym === "g" ? 0.22 : 0.68;
    if (sym === "f") this.hit(kind, Math.max(this.ctx.currentTime, when - 0.03), 0.3);
    const strokes = sym >= "1" && sym <= "3" ? 2 ** Number(sym) : sym === "z" ? Math.max(3, Math.round(Math.min(len, 0.3) / 0.03)) : 1;
    const gap = sym === "z" ? 0.03 : len / strokes;
    for (let i = 0; i < strokes; i++) this.hit(kind, when + i * gap, sym === "z" ? vel * 0.8 ** i : vel);
    // 오픈클로즈(o+): 음표 길이의 절반에서 발로 닫는다
    if (kind === "hho" && sym === "c") this.hit("hhp", when + len / 2, 0.4);
  }

  stop() {
    const t = this.ctx.currentTime;
    this.out.gain.setValueAtTime(this.out.gain.value, t);
    this.out.gain.linearRampToValueAtTime(0, t + 0.02);
    const out = this.out;
    setTimeout(() => out.disconnect(), 60);
  }
}

export interface DrumHit {
  tick: number;
  lane: Lane;
  sym: string;
  /** 다음 타격(같은 손/발)이나 박 끝까지의 틱 — 악보의 음표 길이와 같은 규칙 */
  len: number;
}

/** 마디의 타격들을 시간 순서로 */
export function hitsOf(m: NMeasure): DrumHit[] {
  const st = stepTicks(m);
  const B = beatTicks(m);
  const out: DrumHit[] = [];
  for (const [lane, v] of Object.entries(m.lanes) as [Lane, string][])
    [...(v ?? "")].forEach((sym, i) => sym !== "-" && out.push({ tick: i * st, lane, sym, len: 0 }));
  out.sort((a, b) => a.tick - b.tick);
  for (const h of out) {
    const foot = FEET.includes(h.lane);
    const next = out.find((x) => x.tick > h.tick && FEET.includes(x.lane) === foot)?.tick ?? measureTicks(m);
    h.len = Math.min(next, (Math.floor(h.tick / B) + 1) * B) - h.tick;
  }
  return out;
}
