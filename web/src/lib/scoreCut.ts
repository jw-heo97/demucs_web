import type { ScoreMeasure } from "../types";

/**
 * 악보 쪽을 줄(시스템)마다 나누는 선. 윗줄의 꼬리·발 음표와 아랫줄 위에 적힌 구간 이름·하이햇 표시가 같은 높이에
 * 있는 일이 흔해서, 일직선으로 자르면 어느 한쪽이 잘린다. 그래서 잉크를 피해 구불구불 지나간다.
 */
export interface Seam {
  /** 쪽 좌표의 계단 [x0, x1, y][] (왼쪽 → 오른쪽) */
  steps: [number, number, number][];
  min: number;
  max: number;
}

const flat = (w: number, y: number): Seam => ({ steps: [[0, w, y]], min: y, max: y });

/** 분석의 줄 경계를 쓴 일직선 (그림을 아직 못 받았거나 읽을 수 없을 때) */
export const straightSeams = (pg: { w: number }, rows: ScoreMeasure[]): Seam[] =>
  rows.map((r, i) => flat(pg.w, i ? (rows[i - 1].y1 + r.y0) / 2 : r.y0));

export function findSeams(
  img: HTMLImageElement,
  pg: { w: number; h: number },
  rows: ScoreMeasure[],
): Seam[] {
  const straight = straightSeams(pg, rows);
  try {
    const c = document.createElement("canvas");
    const W = (c.width = img.naturalWidth);
    const H = (c.height = img.naturalHeight);
    const g = c.getContext("2d", { willReadFrequently: true })!;
    g.fillStyle = "#fff";
    g.fillRect(0, 0, W, H);
    g.drawImage(img, 0, 0);
    const k = H / pg.h;
    const B = Math.max(4, Math.round(W / 150)); // 계단 하나의 폭 (px)
    const n = Math.ceil(W / B);
    return rows.map((r, i) => {
      const h = (r.bot - r.top) * k;
      const a = Math.max(0, Math.round(i ? rows[i - 1].bot * k + h * 0.08 : r.top * k - h * 4));
      const m = Math.round(r.top * k - h * 0.15) - a;
      if (m < 4) return straight[i];
      const px = g.getImageData(0, a, W, m).data;
      // 칸마다 잉크 수, 위에서부터 쌓은 합
      const ink = new Float32Array(n * m);
      const dark = (x: number, y: number) => {
        const p = (Math.max(0, Math.min(m - 1, y)) * W + Math.max(0, Math.min(W - 1, x))) * 4;
        return 1 - (px[p] + px[p + 1] + px[p + 2]) / 765;
      };
      for (let y = 0; y < m; y++)
        for (let x = 0; x < W; x++) {
          // 진한 것은 그대로, 흐린 것은 둘레보다 진한 만큼만 — 얇은 셈여림표 선·음표 기둥은 세고 넓은 워터마크는 안 센다
          const d = dark(x, y);
          const v = d > 0.6 ? d : d > 0.08 ? d - Math.min(Math.max(dark(x, y - 3), dark(x, y + 3)), Math.max(dark(x - 3, y), dark(x + 3, y))) : 0;
          if (v > 0.08) ink[Math.floor(x / B) * m + y] += v;
        }
      if (!i) {
        // 첫 줄: 제목과 떨어진 가장 넓은 빈 띠
        let best = 0;
        let at = -1;
        for (let y = 0, run = 0; y < m; y++) {
          let s = 0;
          for (let b = 0; b < n; b++) s += ink[b * m + y];
          run = s ? 0 : run + 1;
          if (run > best) {
            best = run;
            at = y - run / 2;
          }
        }
        return at < 0 ? straight[i] : flat(pg.w, (a + at) / k);
      }
      // 윗줄 음표 바로 밑을 지나가려 한다 — 그 아래 적힌 구간 이름·하이햇 열기(o +)·강세는 아랫줄 것이다
      const want = h * 0.2;
      const cum = new Float32Array(n * (m + 1));
      for (let b = 0; b < n; b++) for (let y = 0; y < m; y++) cum[b * (m + 1) + y + 1] = cum[b * (m + 1) + y] + ink[b * m + y];
      const passed = (b: number, y0: number, y1: number) =>
        Math.abs(cum[b * (m + 1) + y1] - cum[b * (m + 1) + y0]);
      let cost = new Float32Array(m);
      const from = new Int16Array(n * m);
      for (let b = 0; b < n; b++) {
        const next = new Float32Array(m);
        for (let y = 0; y < m; y++) {
          let best = Infinity;
          let bp = y;
          if (!b) best = 0;
          else
            for (let q = 0; q < m; q++) {
              // 위아래로 옮길 때 지나치는 잉크도 자르는 것이다 (양쪽 칸 중 하나라도 비었으면 글자 사이로 본다)
              const v = cost[q] + (q === y ? 0 : 0.6 + 8 * Math.min(passed(b, q, y), passed(b - 1, q, y)));
              if (v < best) {
                best = v;
                bp = q;
              }
            }
          // 바로 위아래에 잉크가 있으면 조금 떨어져서 (가장자리가 실처럼 남지 않게)
          const edge = ink[b * m + Math.max(0, y - 2)] + ink[b * m + Math.min(m - 1, y + 2)];
          next[y] = best + ink[b * m + y] * 30 + edge * 8 + (Math.abs(y - want) / h) * 0.6;
          from[b * m + y] = bp;
        }
        cost = next;
      }
      let y = cost.indexOf(Math.min(...cost));
      const ys = new Array<number>(n);
      for (let b = n - 1; b >= 0; b--) {
        ys[b] = y;
        y = from[b * m + y];
      }
      const steps: Seam["steps"] = [];
      ys.forEach((v, b) => {
        const Y = (a + v + 0.5) / k;
        const x1 = Math.min(W, (b + 1) * B) / k;
        const last = steps[steps.length - 1];
        if (last && last[2] === Y) last[1] = x1;
        else steps.push([(b * B) / k, x1, Y]);
      });
      const all = steps.map((s) => s[2]);
      return { steps, min: Math.min(...all), max: Math.max(...all) };
    });
  } catch {
    return straight; // 다른 주소의 그림이라 읽지 못함
  }
}

/** 두 선 사이만 보이게 하는 clip-path (null = 쪽의 위·아래 끝) */
export function clipBetween(top: Seam | null, bot: Seam | null, pg: { w: number; h: number }): string {
  const X = (x: number) => `${((x / pg.w) * 100).toFixed(3)}%`;
  const Y = (y: number) => `${((y / pg.h) * 100).toFixed(3)}%`;
  const line = (s: Seam | null, y: number) => (s ?? flat(pg.w, y)).steps.flatMap(([x0, x1, v]) => [`${X(x0)} ${Y(v)}`, `${X(x1)} ${Y(v)}`]);
  return `polygon(${[...line(top, 0), ...line(bot, pg.h).reverse()].join(",")})`;
}
