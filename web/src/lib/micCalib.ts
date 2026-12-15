/**
 * 마이크 한 대로 모든 기기의 소리 지연 차이를 재기.
 *
 * 기기들이 정해진 서버 시각에 **차례로** 짧은 처프(1.5→5.5kHz)를 내고, 방장 기기의 마이크가 전부 녹음한다.
 * 예정보다 얼마나 늦게 들어왔는지를 기기끼리 빼면 마이크 쪽 지연은 모두에게 똑같으니 사라진다.
 */
import type { RoomMember } from "./ensemble";
import { metroOut } from "./audioCtx";

/** 한 기기의 차례(ms). 블루투스가 늦게 나와도 다음 차례와 섞이지 않을 만큼 */
export const SLOT = 900;
export const ROUNDS = 4;
/** 차례의 시작보다 이만큼 앞(시계 오차)부터 이만큼 뒤까지 찾는다(ms) */
const BEFORE = 60;
const AFTER = 780;
const CHIRP_SEC = 0.04;
/** 네 번 중 세 번은 가운데 값에서 이 안(ms)에 들어야 믿는다 */
const AGREE = 5;

export interface Measure {
  /** 첫 차례의 서버 시각(ms) */
  at: number;
  /** 소리 낼 순서 (참여 번호) */
  order: number[];
}

/** 모든 차례. 홀수 번째 바퀴는 거꾸로 — 차례를 넘겨 늦은 소리가 매번 같은 기기로 잘못 잡히지 않게 */
export function slotsOf(m: Measure) {
  const out: { n: number; at: number }[] = [];
  for (let r = 0; r < ROUNDS; r++)
    (r % 2 ? [...m.order].reverse() : m.order).forEach((n) => out.push({ n, at: m.at + out.length * SLOT }));
  return out;
}
export const endOf = (m: Measure) => m.at + m.order.length * ROUNDS * SLOT;

function chirp(sr: number) {
  const n = Math.round(CHIRP_SEC * sr);
  const a = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const hann = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n);
    a[i] = hann * Math.sin(2 * Math.PI * (1500 * t + (4000 / CHIRP_SEC / 2) * t * t));
  }
  return a;
}

export function playChirp(ctx: AudioContext, when: number) {
  const data = chirp(ctx.sampleRate);
  const b = ctx.createBuffer(1, data.length, ctx.sampleRate);
  b.getChannelData(0).set(data);
  const s = ctx.createBufferSource();
  s.buffer = b;
  const g = ctx.createGain();
  g.gain.value = 0.6;
  s.connect(g).connect(metroOut(ctx));
  s.start(when);
}

/** 재는 동안 아주 작은 낮은 소리를 깔아 둔다 — 조용하면 잠드는 블루투스 이어폰이 처프 앞을 잘라먹지 않게. 끄는 함수를 준다 */
export function keepAwake(ctx: AudioContext) {
  const o = ctx.createOscillator();
  o.frequency.value = 40;
  const g = ctx.createGain();
  g.gain.value = 0.003;
  o.connect(g).connect(ctx.destination);
  o.start();
  return () => {
    o.stop();
    g.disconnect();
  };
}

const TAP = "mic-tap";
const TAP_SRC = `
registerProcessor('${TAP}', class extends AudioWorkletProcessor {
  constructor() { super(); this.buf = new Float32Array(2048); this.n = 0; }
  process(inputs) {
    const x = inputs[0][0];
    if (x) this.buf.set(x, this.n); else this.buf.fill(0, this.n, this.n + 128);
    if (this.n === 0) this.frame = currentFrame;
    this.n += 128;
    if (this.n >= 2048) { this.port.postMessage({ frame: this.frame, data: this.buf }); this.buf = new Float32Array(2048); this.n = 0; }
    return true;
  }
});`;
const loaded = new WeakMap<BaseAudioContext, Promise<void>>();

/** 마이크 소리를 AudioContext 프레임 번호와 함께 모은다 */
export class MicTap {
  private chunks: { frame: number; data: Float32Array }[] = [];
  /** 방금 들어온 소리의 크기 (0~1) */
  level = 0;
  keep = false;

  static async open(ctx: AudioContext, stream: MediaStream) {
    let p = loaded.get(ctx);
    if (!p) {
      const url = URL.createObjectURL(new Blob([TAP_SRC], { type: "text/javascript" }));
      p = ctx.audioWorklet.addModule(url).finally(() => URL.revokeObjectURL(url));
      loaded.set(ctx, p);
    }
    await p;
    return new MicTap(ctx.createMediaStreamSource(stream), new AudioWorkletNode(ctx, TAP, { outputChannelCount: [1] }), ctx);
  }

  private constructor(
    private src: MediaStreamAudioSourceNode,
    private node: AudioWorkletNode,
    ctx: AudioContext,
  ) {
    node.port.onmessage = (e) => {
      const c = e.data as { frame: number; data: Float32Array };
      let m = 0;
      for (const x of c.data) m = Math.max(m, Math.abs(x));
      this.level = Math.max(m, this.level * 0.8);
      if (this.keep) this.chunks.push(c);
    };
    src.connect(node);
    node.connect(ctx.destination); // 소리는 안 나간다(출력이 0) — 이어져 있어야 돌아간다
  }

  start() {
    this.chunks = [];
    this.keep = true;
  }
  /** 지금까지 모은 소리: data[0] 이 컨텍스트 프레임 frame */
  stop() {
    this.keep = false;
    const c = this.chunks;
    this.chunks = [];
    if (!c.length) return null;
    const frame = c[0].frame;
    const data = new Float32Array(c[c.length - 1].frame + 2048 - frame);
    for (const x of c) data.set(x.data, x.frame - frame);
    return { frame, data };
  }
  close() {
    this.node.port.onmessage = null;
    this.src.disconnect();
    this.node.disconnect();
  }
}

/** data 의 from~to 에서 처프가 시작하는 자리(샘플). 잡음보다 뚜렷하지 않으면 null */
function findChirp(data: Float32Array, from: number, to: number, tpl: Float32Array): number | null {
  const a = Math.max(0, from);
  const n = Math.min(to, data.length - tpl.length) - a;
  if (n <= 0) return null;
  const c = new Float32Array(n);
  let peak = 0;
  let at = 0;
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let k = 0; k < tpl.length; k++) s += data[a + i + k] * tpl[k];
    c[i] = Math.abs(s);
    if (c[i] > peak) {
      peak = c[i];
      at = i;
    }
  }
  // 잡음만 있으면 가장 큰 값도 가운데 값의 6~7배를 못 넘는다
  const noise = Float32Array.from(c).sort()[n >> 1];
  if (peak < 1e-4 || peak < noise * 10) return null;
  // 벽에 튄 소리가 더 클 수 있다 — 조금 앞에 뚜렷한 봉우리가 있으면 그게 직접 온 소리다
  const back = Math.max(0, at - tpl.length / 2);
  for (let i = back; i < at; i++) if (c[i] > peak * 0.6 && c[i] >= c[i + 1] && c[i] >= (c[i - 1] ?? 0)) return a + i;
  return a + at;
}

const mid = (a: number[]) => {
  const s = [...a].sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

export type Heard = { late: number } | { why: "none" | "unsteady" };

/**
 * 기기마다 소리가 예정보다 얼마나 늦었나(ms). 값 자체엔 마이크 지연이 섞여 있어 기기끼리의 차이만 뜻이 있다.
 * frameAt: 서버 시각 → 컨텍스트 프레임 (대강이면 된다. 어긋난 만큼은 모든 기기에 똑같이 들어간다)
 */
export async function analyse(
  rec: { frame: number; data: Float32Array },
  m: Measure,
  sr: number,
  frameAt: (server: number) => number,
): Promise<Map<number, Heard>> {
  const tpl = chirp(sr);
  const got = new Map<number, number[]>(m.order.map((n) => [n, []]));
  for (const s of slotsOf(m)) {
    const f0 = Math.round(frameAt(s.at)) - rec.frame;
    const i = findChirp(rec.data, f0 - Math.round((BEFORE / 1000) * sr), f0 + Math.round((AFTER / 1000) * sr), tpl);
    if (i !== null) got.get(s.n)!.push(((i - f0) / sr) * 1000);
    await new Promise((r) => setTimeout(r)); // 화면이 멈추지 않게 한 차례씩
  }
  const out = new Map<number, Heard>();
  for (const [n, v] of got) {
    if (v.length < 3) {
      out.set(n, { why: v.length ? "unsteady" : "none" });
      continue;
    }
    // 한 번 튄 값이 가운데 값을 끌고 가지 않게, 서로 가까운 값이 가장 많은 무리를 쓴다
    const best = v.map((x) => v.filter((y) => Math.abs(x - y) <= AGREE)).sort((x, y) => y.length - x.length)[0];
    out.set(n, best.length >= 3 ? { late: mid(best) } : { why: "unsteady" });
  }
  return out;
}

/**
 * 가장 늦은 기기를 0 으로 두고 나머지를 그만큼 늦춘다 (앞당기는 쪽은 시작 직후 소리가 잘릴 수 있다).
 * 안 잡힌 기기가 있으면 그 기기와의 관계가 안 깨지게, 잡힌 첫 기기의 지금 값(old)을 그대로 두고 거기에 맞춘다.
 */
export function trimsOf(heard: Map<number, Heard>, old: (n: number) => number): Record<number, number> {
  const ok = [...heard].flatMap(([n, h]) => ("late" in h ? [[n, h.late] as const] : []));
  const zero = ok.length === heard.size ? Math.max(...ok.map(([, l]) => l)) : ok[0][1] - old(ok[0][0]);
  return Object.fromEntries(ok.map(([n, l]) => [n, Math.round(l - zero)]));
}

export const memberLabel = (m: RoomMember) => `${m.name} · ${m.device}`;
