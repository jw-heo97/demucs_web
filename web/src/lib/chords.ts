import type { Bar, ChordSeg } from "../types";
import { stepOf } from "./songmap";

/** 마디 번호 → 코드 1개(마디 전체) 또는 2개(앞 반, 뒤 반. ""=없음) */
export type ChordMap = Record<number, string[]>;

export interface Slot {
  s: number;
  e: number;
}

/**
 * 마디를 나눈 시간대 1~2개. 홀수 박이면 앞쪽이 한 박 길다 (3/4 → 2박 + 1박).
 * 서버 app/chords.py 의 slots 와 같은 규칙.
 */
export function slotsOf(bars: Bar[], i: number, duration: number): Slot[] {
  const b = bars[i];
  const step = stepOf(b.bpm, b.beat_unit);
  const e = Math.min(b.start + b.beats_per_bar * step, bars[i + 1]?.start ?? Infinity, duration);
  const s = Math.max(0, b.start);
  if (e - s < 0.1) return [];
  const m = b.start + Math.ceil(b.beats_per_bar / 2) * step;
  return b.beats_per_bar >= 2 && s + 0.05 < m && m < e - 0.05 ? [{ s, e: m }, { s: m, e }] : [{ s, e }];
}

/** 지금 송 맵의 마디마다 코드. 앞뒤 반 마디가 같으면 하나로 합친다. */
export function chordMap(segs: ChordSeg[], bars: Bar[], duration: number): ChordMap {
  const out: ChordMap = {};
  const list = [...segs].sort((a, b) => a.s - b.s);
  let k = 0;
  for (let i = 0; i < bars.length; i++) {
    const names = slotsOf(bars, i, duration).map(({ s, e }) => {
      while (k < list.length && list[k].e <= s) k++;
      let best = 0;
      let name = "";
      for (let n = k; n < list.length && list[n].s < e; n++) {
        const o = Math.min(e, list[n].e) - Math.max(s, list[n].s);
        if (o > best) {
          best = o;
          name = list[n].c;
        }
      }
      return best >= (e - s) * 0.3 ? name : "";
    });
    if (names.some(Boolean)) out[bars[i].bar] = names.length === 2 && names[0] === names[1] ? [names[0]] : names;
  }
  return out;
}

/** 그 시간대를 새 코드로 바꾼 목록 (서버 응답 전에 화면부터 바꾼다) */
export function applyEdit(segs: ChordSeg[], items: { s: number; e: number; c: string }[]): ChordSeg[] {
  let out = segs;
  for (const it of items) {
    out = out.flatMap((x) => {
      if (x.e <= it.s || x.s >= it.e) return [x];
      const r: ChordSeg[] = [];
      if (x.s < it.s) r.push({ ...x, e: it.s });
      if (x.e > it.e) r.push({ ...x, s: it.e });
      return r;
    });
    out = [...out, { ...it, edited: true }];
  }
  return out;
}

export const SHARP = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
export const FLAT = ["C", "Db", "D", "Eb", "E", "F", "Gb", "G", "Ab", "A", "Bb", "B"];

/** 버튼으로 고르는 종류: [표기, 구성음(반음)] */
export const QUALITIES: [string, number[]][] = [
  ["", [0, 4, 7]],
  ["m", [0, 3, 7]],
  ["7", [0, 4, 7, 10]],
  ["maj7", [0, 4, 7, 11]],
  ["m7", [0, 3, 7, 10]],
  ["sus4", [0, 5, 7]],
  ["7sus4", [0, 5, 7, 10]],
  ["sus2", [0, 2, 7]],
  ["6", [0, 4, 7, 9]],
  ["m6", [0, 3, 7, 9]],
  ["add9", [0, 4, 7, 14]],
  ["9", [0, 4, 7, 10, 14]],
  ["m7b5", [0, 3, 6, 10]],
  ["dim", [0, 3, 6]],
  ["dim7", [0, 3, 6, 9]],
  ["aug", [0, 4, 8]],
];

/** "Gm7/D" → {root, quality, bass}. 근음을 못 읽으면 null */
export function parseChord(name: string) {
  const m = /^([A-G][#b]?)(.*?)(?:\/([A-G][#b]?))?$/.exec(name);
  return m ? { root: m[1], quality: m[2], bass: m[3] ?? "" } : null;
}

/** 음 이름 → 0~11 */
export function pitchOf(note: string): number {
  const base = "C D EF G A B".indexOf(note[0]);
  return (base + (note[1] === "#" ? 1 : note[1] === "b" ? 11 : 0)) % 12;
}

/** 코드 구성음 (MIDI). 모르는 종류면 3화음으로 */
export function notesOf(name: string): number[] {
  const p = parseChord(name);
  if (!p) return [];
  const r = pitchOf(p.root);
  const iv = QUALITIES.find(([q]) => q === p.quality)?.[1] ?? (/^m(?!aj)/.test(p.quality) ? [0, 3, 7] : [0, 4, 7]);
  return [36 + (p.bass ? pitchOf(p.bass) : r), ...iv.map((x) => 60 + r + x - (r > 6 ? 12 : 0))];
}

/** 직접 친 글자를 코드로 다듬는다. 코드로 읽을 수 없으면 null ("" 는 코드 없음) */
export function cleanChord(v: string): string | null {
  const s = v
    .trim()
    .replace(/♯/g, "#")
    .replace(/♭/g, "b")
    .replace(/(^|\/)([a-g])/g, (_, a: string, b: string) => a + b.toUpperCase());
  if (!s || s === "-") return "";
  return /^[A-G][#b]?[0-9A-Za-z+\-#()°øΔ]{0,12}(\/[A-G][#b]?)?$/.test(s) ? s : null;
}
