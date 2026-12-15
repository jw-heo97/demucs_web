/**
 * 합주의 시간 계산 — 서버 시계 ↔ 이 기기의 performance.now ↔ AudioContext 시계.
 *
 * 서버는 "서버 시각 at 에 곡의 pos 가 소리 난다" 만 알려 준다 (app/ensemble.py). 여기서 그 시각을 이 기기의
 * AudioContext 시각으로 바꾸고, 구간 반복이 몇 바퀴째인지도 계산한다. 모든 기기가 같은 식을 쓰므로 바퀴마다
 * 신호를 주고받지 않아도 같이 돈다.
 */

export interface RoomLoop {
  start: number;
  end: number;
  from: number;
  to: number;
  label: string;
}

export interface RoomPlay {
  /** 서버 시각(ms): 이때 곡의 pos 가 들린다 */
  at: number;
  pos: number;
  /** 곡 길이(초) */
  dur: number;
  /** 첫 시작 앞의 예비박 수 */
  clicks: number;
  /** 반복 시작 앞에서 예비박에 쓰는 시간(초, 실제 시간) */
  lead: number;
}

export interface Transport {
  song: string | null;
  /** 멈춰 있을 때의 위치 */
  pos: number;
  rate: number;
  loop: RoomLoop | null;
  count: number;
  play: RoomPlay | null;
}

export interface RoomMember {
  n: number;
  name: string;
  device: string;
  song: string | null;
  ready: boolean;
  pct: number;
  rtt: number;
  trim: number;
}

/** 방장이 정한 음소거·솔로 (트랙 이름: drums, click, trk:…). 모든 기기가 똑같이 듣는다 */
export interface RoomMix {
  muted: string[];
  solo: string[];
}

export interface RoomState {
  hostName: string;
  hostN: number | null;
  hostAway: boolean;
  canTake: boolean;
  me: number | null;
  isHost: boolean;
  members: RoomMember[];
  transport: Transport;
  mix: RoomMix;
}

/** 반복 끝에서 다음 예비박까지 쉬는 시간(초) — 혼자 재생할 때(Mixer)와 같다 */
export const LOOP_GAP = 0.5;

export interface Segment {
  /** 몇 바퀴째 (반복이 아니면 0) */
  k: number;
  /** 서버 시각(ms): pos 가 들리는 순간 / 이 바퀴가 끝나는 순간 */
  at: number;
  end: number;
  pos: number;
  clicks: number;
}

/** 서버 시각 now 에 재생 중이거나 곧 시작할 바퀴. 곡이 끝났거나 멈춰 있으면 null */
export function segmentAt(t: Transport, now: number): Segment | null {
  const p = t.play;
  if (!p) return null;
  const stop = t.loop && p.pos < t.loop.end ? t.loop.end : p.dur;
  const end0 = p.at + ((stop - p.pos) / t.rate) * 1000;
  if (now < end0) return { k: 0, at: p.at, end: end0, pos: p.pos, clicks: p.clicks };
  if (!t.loop || stop !== t.loop.end) return null;
  const lead = (LOOP_GAP + p.lead) * 1000;
  const period = lead + ((t.loop.end - t.loop.start) / t.rate) * 1000;
  const k = Math.floor((now - end0) / period);
  return { k: k + 1, at: end0 + k * period + lead, end: end0 + (k + 1) * period, pos: t.loop.start, clicks: t.count };
}

const median = (a: number[]) => {
  const s = [...a].sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/**
 * 서버 시계 − performance.now (ms). 왕복이 가장 짧았던 핑들만 믿는다 — 늦게 온 핑은 어느 쪽 길에서 늦었는지
 * 몰라서 그 절반만큼 틀릴 수 있다. 두 시계가 벌어지는 속도(수십 ppm)는 30초에 1~2ms 라 오래된 핑은 버린다.
 */
export class ServerClock {
  private samples: { at: number; rtt: number; off: number }[] = [];
  offset: number | null = null;
  rtt = 0;

  /** sent/got: 보낸·받은 performance.now, r/s: 서버가 받은·보낸 서버 시각 */
  add(sent: number, got: number, r: number, s: number) {
    const rtt = got - sent - (s - r);
    const off = (r - sent + (s - got)) / 2;
    // 왕복 지연으로 설명되지 않게 다르면 서버가 다시 켜져 시계가 바뀐 것이다 — 처음부터 다시 잰다
    if (this.offset !== null && Math.abs(off - this.offset) > rtt / 2 + 100) {
      this.samples = [];
      this.offset = null;
    }
    this.samples.push({ at: got, rtt, off });
    const fresh = this.samples.filter((x) => got - x.at < 30_000);
    // 끊겼다 돌아온 직후엔 새 핑이 몇 개뿐이다 — 하나만 믿으면 몇 ms 튀므로 그동안은 옛 것도 같이 쓴다
    this.samples = fresh.length >= 10 ? fresh : this.samples.slice(-12);
    if (this.samples.length < 5) return;
    const best = Math.min(...this.samples.map((x) => x.rtt));
    this.offset = median(this.samples.filter((x) => x.rtt <= best + 2).map((x) => x.off));
    this.rtt = best;
  }
  /** 지금 서버 시각(ms). 아직 충분히 못 쟀으면 null */
  now() {
    return this.offset === null ? null : performance.now() + this.offset;
  }
}

/**
 * AudioContext 시각(ms) − performance.now: 지금 **귀에 들리는** 소리가 컨텍스트의 몇 초인가.
 * 브라우저가 아는 출력 지연이 들어간다. 블루투스처럼 브라우저가 모르는 지연은 사람이 ±ms 로 맞춘다.
 * 한 번 잰 값은 몇 ms 씩 흔들려서 최근 4초의 중앙값을 쓴다.
 */
export class OutputClock {
  private samples: { at: number; d: number }[] = [];
  private off = 0;

  sample(ctx: AudioContext) {
    if (ctx.state !== "running") {
      this.samples = [];
      return;
    }
    const now = performance.now();
    const ts = ctx.getOutputTimestamp?.();
    let d: number;
    if (ts?.contextTime && ts.performanceTime && Math.abs(now - ts.performanceTime) < 1000) {
      d = ts.contextTime * 1000 - ts.performanceTime;
    } else {
      const lat = (ctx as { outputLatency?: number }).outputLatency || ctx.baseLatency || 0;
      d = (ctx.currentTime - lat) * 1000 - now;
    }
    // 출력 장치가 바뀌거나 소리가 끊겼다 이어지면 값이 뛴다 — 옛 값을 버리고 새로 잰다
    if (this.samples.length && Math.abs(d - median(this.samples.map((x) => x.d))) > 25) {
      if (++this.off >= 4) {
        this.samples = [];
        this.off = 0;
      } else return;
    } else this.off = 0;
    this.samples.push({ at: now, d });
    this.samples = this.samples.filter((x) => now - x.at < 4000);
  }
  /** 믿을 만큼 쟀나 */
  get ready() {
    return this.samples.length >= 5;
  }
  /** performance.now 시각 p 에 들리는 컨텍스트 시각(초) */
  ctxAt(p: number) {
    return (p + median(this.samples.map((x) => x.d))) / 1000;
  }
}

/** 이 기기의 종류 — 같은 사람이 여러 대를 쓸 때 목록에서 구별한다 */
export function deviceLabel() {
  const ua = navigator.userAgent;
  if (/iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return "아이패드";
  if (/iPhone/.test(ua)) return "아이폰";
  if (/Android/.test(ua)) return "안드로이드";
  if (/Macintosh/.test(ua)) return "맥";
  if (/Windows/.test(ua)) return "윈도우 PC";
  return "기기";
}
