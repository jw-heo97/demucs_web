import { useEffect, useMemo, useRef, useState } from "react";
import { audioCtx, metroOut } from "../lib/audioCtx";
import { cleanChord, FLAT, notesOf, parseChord, pitchOf, QUALITIES, SHARP, slotsOf, type ChordMap } from "../lib/chords";
import type { Bar } from "../types";
import type { ChordItem } from "./Chords";

/** 고른 코드를 짧게 들려준다 */
function playChord(name: string) {
  const notes = notesOf(name);
  if (!notes.length) return;
  const ctx = audioCtx();
  void ctx.resume();
  const g = ctx.createGain();
  const t = ctx.currentTime + 0.02;
  g.gain.setValueAtTime(0, t);
  g.gain.linearRampToValueAtTime(0.45 / notes.length, t + 0.015);
  g.gain.exponentialRampToValueAtTime(0.0005, t + 1.1);
  g.connect(metroOut(ctx));
  for (const n of notes) {
    const o = ctx.createOscillator();
    o.type = "triangle";
    o.frequency.value = 440 * 2 ** ((n - 69) / 12);
    o.connect(g);
    o.start(t);
    o.stop(t + 1.15);
  }
}

/**
 * 코드 고치기 판 (송 맵). 화면 아래에 떠 있고, 고른 마디의 코드를 버튼으로 바꾼다. 누르는 즉시 저장된다.
 * 한 마디를 앞 반 · 뒤 반으로 나눌 수 있다.
 */
export function ChordEditor({
  bars,
  duration,
  chords,
  bar,
  onBar,
  onEdit,
  onPlay,
  playing,
  onClose,
}: {
  bars: Bar[];
  duration: number;
  chords: ChordMap;
  bar: number;
  onBar: (bar: number) => void;
  onEdit: (items: ChordItem[]) => void;
  /** 이 마디부터 재생 */
  onPlay: (bar: number) => void;
  playing: boolean;
  onClose: () => void;
}) {
  const i = bars.findIndex((b) => b.bar === bar);
  const slots = useMemo(() => (i < 0 ? [] : slotsOf(bars, i, duration)), [bars, i, duration]);
  const names = chords[bar] ?? [];
  // '나누기' 를 눌렀지만 아직 앞뒤가 같은 마디 (저장된 값으로는 구분되지 않는다)
  const [splitBar, setSplitBar] = useState<number | null>(null);
  const split = slots.length === 2 && (names.length === 2 || splitBar === bar);
  const [half, setHalf] = useState(0);
  const h = split ? half : 0;
  const [text, setText] = useState<string | null>(null);
  const [bad, setBad] = useState(false);
  useEffect(() => {
    setText(null);
    setBad(false);
  }, [bar, h]);
  useEffect(() => setSplitBar((b) => (b === bar ? b : null)), [bar]);

  const at = (k: number) => names[k] ?? names[0] ?? "";
  const cur = at(h);
  const p = parseChord(cur);
  const root = p?.root ?? "";
  const quality = p?.quality ?? "";
  const bass = p?.bass ?? "";

  // 되돌리기: 바꾸기 전의 그 자리 값
  const undo = useRef<{ bar: number; items: ChordItem[] }[]>([]);
  const [undoN, setUndoN] = useState(0);
  const commit = (items: ChordItem[]) => {
    undo.current.push({ bar, items: slots.map((s, k) => ({ ...s, c: at(k) })) });
    setUndoN(undo.current.length);
    onEdit(items);
  };
  const set = (c: string) => {
    if (!slots.length) return;
    if (!playing) playChord(c);
    if (c === cur) return;
    if (split) setSplitBar(bar); // 앞뒤가 같아져도 나눈 채로 둔다
    commit(split ? [{ ...slots[h], c }] : [{ s: slots[0].s, e: slots[slots.length - 1].e, c }]);
  };
  const back = () => {
    const u = undo.current.pop();
    setUndoN(undo.current.length);
    if (!u) return;
    onEdit(u.items);
    onBar(u.bar);
  };
  /** 다음(이전) 칸: 나뉜 마디면 앞 반 → 뒤 반 → 다음 마디 */
  const go = (d: 1 | -1) => {
    if (split && h === (d > 0 ? 0 : 1)) return setHalf(d > 0 ? 1 : 0);
    const n = bars[i + d];
    if (!n) return;
    setHalf(d > 0 ? 0 : 1); // 나뉘지 않은 마디면 어차피 마디 전체
    onBar(n.bar);
  };

  // 이 곡에 많이 나온 코드부터 — 대개 한 번 눌러 끝난다
  const used = useMemo(() => {
    const n = new Map<string, number>();
    for (const v of Object.values(chords)) for (const c of v) if (c) n.set(c, (n.get(c) ?? 0) + 1);
    return [...n.entries()].sort((a, b) => b[1] - a[1]);
  }, [chords]);
  const notes = useMemo(() => {
    let flat = 0;
    for (const [c, n] of used) flat += c[1] === "b" ? n : c[1] === "#" ? -n : 0;
    return flat >= 0 ? FLAT : SHARP;
  }, [used]);
  const build = (r: string, q: string, b: string) => r + q + (b && pitchOf(b) !== pitchOf(r) ? `/${b}` : "");

  const submit = () => {
    const c = cleanChord(text ?? cur);
    if (c === null) return setBad(true);
    set(c);
    setText(null);
    go(1);
  };

  if (i < 0) return null;
  return (
    <div className="chord-dock" role="dialog" aria-label="코드 고치기">
      <div className="chord-row">
        <button className="ghost" onClick={() => go(-1)} disabled={i === 0 && h === 0} aria-label="이전 칸">‹</button>
        <b className="chord-barno">{bar}마디</b>
        <button className="ghost" onClick={() => go(1)} disabled={i === bars.length - 1 && (!split || h === 1)} aria-label="다음 칸">›</button>
        <div className="chord-slots">
          {(split ? [0, 1] : [0]).map((k) => (
            <button key={k} className={`ghost chord-slot${k === h ? " on" : ""}`} onClick={() => setHalf(k)}>
              <small>{split ? (k ? "뒤 반" : "앞 반") : "마디 전체"}</small>
              {at(k) || "없음"}
            </button>
          ))}
        </div>
        {slots.length === 2 &&
          (split ? (
            <button
              className="ghost"
              title="마디 전체를 지금 고른 코드 하나로"
              onClick={() => {
                setSplitBar(null);
                setHalf(0);
                if (names.length === 2) commit([{ s: slots[0].s, e: slots[1].e, c: cur }]);
              }}
            >
              하나로
            </button>
          ) : (
            <button
              className="ghost"
              title="앞 반과 뒤 반을 따로 정합니다"
              onClick={() => {
                setSplitBar(bar);
                setHalf(1);
              }}
            >
              둘로 나누기
            </button>
          ))}
        <span style={{ flex: 1 }} />
        <button className="ghost" onClick={() => onPlay(bar)} title="이 마디부터 재생">▶ 여기부터</button>
        <button className="ghost" onClick={back} disabled={!undoN} title="되돌리기" aria-label="되돌리기">↶</button>
        <button onClick={onClose}>끝</button>
      </div>

      {used.length > 0 && (
        <div className="chord-row">
          <span className="meta chord-lab">이 곡</span>
          <div className="chord-keys scroll">
            {used.slice(0, 16).map(([c]) => (
              <button key={c} className={`ghost${c === cur ? " on" : ""}`} onClick={() => set(c)}>{c}</button>
            ))}
          </div>
        </div>
      )}
      <div className="chord-row">
        <span className="meta chord-lab">근음</span>
        <div className="chord-keys">
          {notes.map((n) => (
            <button key={n} className={`ghost${root && pitchOf(root) === pitchOf(n) ? " on" : ""}`} onClick={() => set(root && pitchOf(root) === pitchOf(n) ? cur : n)}>
              {n}
            </button>
          ))}
        </div>
      </div>
      <div className="chord-row">
        <span className="meta chord-lab">종류</span>
        <div className="chord-keys">
          {QUALITIES.map(([q]) => (
            <button key={q} className={`ghost${root && quality === q ? " on" : ""}`} disabled={!root} onClick={() => set(build(root, q, bass))}>
              {q || "장3화음"}
            </button>
          ))}
        </div>
      </div>
      <div className="chord-row">
        <span className="meta chord-lab">베이스</span>
        <select
          value={bass ? String(pitchOf(bass)) : ""}
          disabled={!root}
          onChange={(e) => set(build(root, quality, e.target.value === "" ? "" : notes[Number(e.target.value)]))}
        >
          <option value="">근음 그대로</option>
          {notes.map((n, k) => (
            <option key={n} value={k}>/{n}</option>
          ))}
        </select>
        <input
          type="text"
          className={`chord-text${bad ? " bad" : ""}`}
          value={text ?? cur}
          placeholder="직접 쓰기: Gm7, F/A"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          onFocus={(e) => e.target.select()}
          onChange={(e) => {
            setText(e.target.value);
            setBad(false);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") submit();
            else if (e.key === "Escape") setText(null);
          }}
        />
        <button className="ghost" onClick={submit} title="저장하고 다음 칸으로 (Enter)">넣고 다음 ›</button>
        <button className="ghost" onClick={() => set("")} disabled={!cur}>코드 없음</button>
        {bad && <span className="err">코드로 읽을 수 없습니다</span>}
      </div>
    </div>
  );
}
