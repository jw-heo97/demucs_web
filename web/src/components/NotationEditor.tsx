import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api } from "../api";
import { choose, confirmBox } from "../lib/dialog";
import { useDrumPreview } from "../hooks/useDrumPreview";
import type { useAudioEngine } from "../hooks/useAudioEngine";
import { useMe } from "../lib/me";
import {
  LANES,
  FEET,
  BEAT_DIVS,
  BEAT_DIV_LABEL,
  beatDiv,
  beatTicks,
  changeMeter,
  compact,
  setBeatDiv,
  stepTicks,
  toFine,
  emptyMeasure,
  nextSymbol,
  resample,
  sameContent,
  setCell,
  stepChoices,
  type Lane,
  type NMeasure,
  type Notation,
} from "../lib/notation";
import type { Bar, Job, MapRange, ScoreData, SongMap } from "../types";
import { DrawPad } from "./DrawPad";
import { NotationView } from "./NotationView";
import { MeasurePatch, PATCH_SPAN, ScoreCrop, ScoreSheet, measureOfBar, patchDeco } from "./ScoreView";

/** 편집 칸에 한 번에 띄울 수 있는 마디 수 */
const VIEWS = [1, 4, 8];
/** 칸과 단추에 보이는 글자 (저장은 한 글자) */
const symText = (s: string) => (s === "c" ? "o+" : s);
const SYM_LABEL: Record<string, string> = {
  x: "침", ">": "악센트", g: "고스트", f: "플램", o: "열린 HH", "+": "닫힌 HH", c: "열고 바로 닫기",
  "1": "더블 (사선 1)", "2": "사선 2", "3": "사선 3", z: "버즈", "-": "지우개",
};

/**
 * 송 맵의 악보 편집 (음표 수준). 평소에는 보기만 한다 — 마디를 누르면 그 마디로 이동.
 * '편집' 을 눌러 편집 모드에 들어가면 마디를 누를 때 아래에 그 마디의 칸 편집기가 열린다.
 * 칸을 누르면 고른 기호를 넣고(같은 기호면 지움), 오선 악보가 바로 다시 그려진다.
 * 저장하면 서버에 통째로 (바로 전 것은 이력에).
 */
export function NotationEditor({
  job,
  bars,
  bar,
  map,
  onSeek,
  onPlayFrom,
  onApplyMap,
  score,
  inline,
  onDone,
  engine,
}: {
  /** 이 곡의 재생 엔진 (미리 듣기를 곡과 같이 할 때) */
  engine: ReturnType<typeof useAudioEngine>;
  job: Job;
  /** 악보 칸 자리에서 바로 편집 (악보 편집 단추로 열 때) — 열리자마자 편집 모드 */
  inline?: boolean;
  /** 편집을 끝냈을 때 (악보 칸으로 돌아간다) */
  onDone?: () => void;
  /** 원래 악보(PDF·영상 악보 그림). 있으면 그 위에서 고칠 마디를 고르고, 고친 마디만 덮어 그린다 */
  score?: ScoreData | null;
  /** 송 맵 마디 (빈 악보를 만들 때 박자·구간을 가져온다) */
  bars: Bar[];
  /** 지금 재생 마디 */
  bar: number;
  map: SongMap | null;
  onSeek: (bar: number) => void;
  onPlayFrom: (bar: number) => void;
  /** 악보의 박자·구간으로 송 맵을 바꾼다 */
  onApplyMap: (m: SongMap) => void;
}) {
  const { canEdit } = useMe();
  const [nt, setNt] = useState<Notation | null | undefined>(undefined);
  const [sel, setSel] = useState<{ from: number; to: number } | null>(null);
  const [dirty, setDirty] = useState(false);
  const [editing, setEditing] = useState(false);
  // 손으로 그리기: 그릴 마디 범위 (편집 칸 대신 그리기 판이 뜬다)
  const [draw, setDraw] = useState<{ from: number; to: number } | null>(null);
  const [lines, setLines] = useState<[number, number][]>([]);
  const [msg, setMsg] = useState("");
  const [tool, setTool] = useState("x");
  const [clip, setClip] = useState<NMeasure[] | null>(null);
  const latest = useRef<Notation | null | undefined>(null);
  latest.current = nt;
  const undo = useRef<Notation[]>([]);
  const redo = useRef<Notation[]>([]);
  const has = job.files.some((f) => f.rel === "_notation.json");

  useEffect(() => {
    let alive = true;
    setNt(undefined);
    setSel(null);
    setDirty(false);
    setEditing(false);
    undo.current = [];
    redo.current = [];
    if (!has) {
      setNt(null);
      return;
    }
    api.notation(job.id).then((n) => alive && setNt(n)).catch(() => alive && setNt(null));
    return () => {
      alive = false;
    };
    // 파일이 바뀌면(다른 기기·AI) 다시 받는다 — 저장 안 한 편집이 있으면 덮지 않는다
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [job.id, has]);

  // 늘 바로 앞 상태에서 고친다 — 칸을 빠르게 연달아 누르면 화면이 다시 그려지기 전에 다음 누름이 온다
  const update = (f: (prev: Notation) => Notation) => {
    setNt((prev) => {
      if (!prev) return prev;
      const next = f(prev);
      if (next === prev) return prev;
      // 개발 모드(StrictMode)는 이 함수를 두 번 부른다 — 같은 상태를 두 번 넣지 않게
      if (undo.current[undo.current.length - 1] !== prev) undo.current.push(prev);
      undo.current = undo.current.slice(-100);
      redo.current = [];
      return next;
    });
    setDirty(true);
  };
  const change = (next: Notation) => {
    setNt((prev) => {
      if (prev && undo.current[undo.current.length - 1] !== prev) undo.current.push(prev);
      undo.current = undo.current.slice(-100);
      redo.current = [];
      return next;
    });
    setDirty(true);
  };
  const original = !!score && score.measures.length > 0;
  // 안 고친 마디를 열 때 '들어 있는 음표로 시작 / 비우고 새로' 를 고른 마디들 (이번 편집 동안)
  const [decided, setDecided] = useState<Set<number>>(() => new Set());
  // 원본 악보에서 읽기: 읽는 중인 마디·걸린 초, 이번 편집에서 이미 읽어 본 마디(자동은 한 번만)
  const [reading, setReading] = useState<{ bar: number; sec: number } | null>(null);
  const [readNote, setReadNote] = useState<{ bar: number; text: string } | null>(null);
  const triedRead = useRef(new Set<number>());
  const editMeasure = (n: number, f: (m: NMeasure) => NMeasure) =>
    update((prev) => {
      const ms = prev.measures.slice();
      ms[n - 1] = { ...f(ms[n - 1]), edited: true };
      return { ...prev, measures: ms };
    });

  function createEmpty() {
    const ms: NMeasure[] = (bars.length ? bars : [{ bar: 1, beats_per_bar: 4, beat_unit: 4, name: "" } as Bar]).map((b, i, arr) => {
      const m = emptyMeasure(b.beats_per_bar, b.beat_unit, b.beat_unit === 8 ? b.beats_per_bar * 2 : b.beats_per_bar * 4);
      if (b.name && (i === 0 || arr[i - 1].name !== b.name)) m.section = b.name;
      return m;
    });
    change({ version: 1, tempo: map?.bpm, measures: ms });
    setEditing(true);
    // 원본 악보가 있으면 고칠 마디를 직접 고른다
    if (!original) setSel({ from: 1, to: 1 });
  }

  async function save(): Promise<boolean> {
    if (!nt) return false;
    setMsg("저장 중…");
    try {
      const saved = await api.saveNotation(job.id, nt, "편집");
      setNt(saved);
      setDirty(false);
      setMsg("저장했습니다.");
      return true;
    } catch (e) {
      setMsg((e as Error).message);
      return false;
    }
  }

  // 편집 끝 — 저장 안 한 게 있으면 저장할지 버릴지 묻는다
  async function endEdit() {
    if (dirty) {
      const v = await choose({
        title: "편집 끝내기",
        message: "저장하지 않은 변경이 있습니다.",
        items: [
          { label: "저장하고 끝내기", value: "save" },
          { label: "변경 버리기", sub: "마지막으로 저장한 악보로 되돌립니다", value: "drop" },
        ],
      });
      if (v === "save") {
        if (!(await save())) return;
      } else if (v === "drop") {
        try {
          setNt(has ? await api.notation(job.id) : null);
        } catch {
          setNt(null);
        }
        setDirty(false);
        setMsg("");
      } else return;
    }
    undo.current = [];
    redo.current = [];
    setSel(null);
    setDraw(null);
    setEditing(false);
    onDone?.();
  }

  // 악보의 박자·구간 → 송 맵 구간 (1마디 1박·BPM 은 그대로)
  function toMap() {
    if (!nt || !map) return;
    const ranges: MapRange[] = [];
    let prev: NMeasure | null = null;
    nt.measures.forEach((m, i) => {
      const meter = !prev || prev.beats !== m.beats || prev.unit !== m.unit;
      if (i === 0 || meter || m.section) {
        ranges.push({
          from_bar: i + 1,
          name: m.section ?? "",
          beats_per_bar: m.beats,
          beat_unit: m.unit,
          bpm: null,
          click_beats: null,
        } as MapRange);
      }
      prev = m;
    });
    onApplyMap({ ...map, ranges });
  }

  const cur = sel ? nt?.measures[sel.from - 1] ?? null : null;

  // ---- 한 번에 띄우는 마디 수. 여러 마디면 sel 은 그 안에서 지금 다루는 마디다 ----
  const [view, setView] = useState(() => {
    const v = Number(localStorage.getItem("notation.view"));
    return VIEWS.includes(v) ? v : 1;
  });
  const [winTop, setWinTop] = useState<number | null>(null);
  // 고른 마디가 띄운 범위를 벗어나면 그 마디부터 다시 띄운다
  const top = !sel ? 0 : winTop != null && sel.from >= winTop && sel.from < winTop + view ? winTop : sel.from;
  useEffect(() => setWinTop(top || null), [top]);
  const shown = nt && sel ? Array.from({ length: Math.min(view, nt.measures.length - top + 1) }, (_, i) => top + i) : [];
  /** 마디 b 로 — 띄운 범위도 정할 때는 from */
  const go = (b: number, from?: number) => {
    if (from != null) setWinTop(from);
    setSel({ from: b, to: b });
  };

  // 원본 악보의 그 마디를 AI 가 받아 적어 칸을 채운다 — 제안일 뿐이라 '고친 마디'(덮개)로 치지 않는다
  async function readFromScore(b: number) {
    const m = nt?.measures[b - 1];
    if (!m || reading) return;
    triedRead.current.add(b);
    const t0 = Date.now();
    setReading({ bar: b, sec: 0 });
    setReadNote(null);
    const tick = window.setInterval(() => setReading({ bar: b, sec: Math.round((Date.now() - t0) / 1000) }), 1000);
    try {
      const r = await api.readMeasure(job.id, b, m.beats, m.unit, m.steps);
      const got = r.measures?.[0];
      // 읽는 동안 이 마디를 직접 고쳤으면 그대로 둔다
      const kept = latest.current?.measures[b - 1] !== m;
      if (got && !kept) {
        update((prev) => {
          const ms = prev.measures.slice();
          const old = ms[b - 1];
          if (old !== m) return prev;
          ms[b - 1] = { ...old, steps: got.steps, lanes: got.lanes, simile: false, divs: undefined };
          return { ...prev, measures: ms };
        });
        setDecided((d) => new Set(d).add(b));
      }
      setReadNote(kept ? { bar: b, text: "읽는 동안 고치신 내용이 있어 그대로 뒀습니다" } : { bar: b, text: `원본에서 읽음 (${r.seconds ?? Math.round((Date.now() - t0) / 1000)}초)${r.note ? ` — ${r.note}` : ""}` });
    } catch (e) {
      setReadNote({ bar: b, text: `원본에서 읽지 못했습니다: ${(e as Error).message}` });
    } finally {
      window.clearInterval(tick);
      setReading(null);
    }
  }
  // 아직 안 고쳤고 비어 있는 마디를 열면 원본에서 한 번 읽어 둔다
  useEffect(() => {
    if (!original || !editing || !canEdit || !sel || !cur || reading) return;
    if (cur.edited || Object.keys(cur.lanes).length || triedRead.current.has(sel.from)) return;
    void readFromScore(sel.from);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sel?.from, editing, original]);
  const [extraLanes, setExtraLanes] = useState<Lane[]>([]);
  const mismatch = useMismatch(nt ?? null, bars);
  const lanesShown = useMemo<Lane[]>(() => {
    if (!cur) return [];
    // 여러 마디를 띄우면 줄이 서로 맞게 모두 같은 악기를 보인다
    const used = new Set(nt!.measures.slice(top - 1, top - 1 + view).concat(cur).flatMap((m) => Object.keys(m.lanes) as Lane[]));
    const base: Lane[] = ["cr", "hh", "sn", "t1", "t2", "ft", "bd", "hhp"];
    return LANES.map((l) => l.key).filter((k) => used.has(k) || base.includes(k) || extraLanes.includes(k));
  }, [nt, cur, top, view, extraLanes]);

  // ---- 드럼 소리로 미리 듣기: 고른 마디들을 되풀이 ----
  const [speed, setSpeed] = useState(1);
  // 곡에서 드럼만 끄고 같이 듣기 — 드럼 스템이 따로 있고 송 맵이 있어야 한다
  const canSong = engine.tracks.some((t) => t.key === "drums") && engine.tracks.length > 1 && bars.length > 0;
  const [withSong, setWithSong] = useState(() => localStorage.getItem("notation.withSong") === "1");
  const song = canSong && withSong;
  const [hitSound, setHitSound] = useState(() => localStorage.getItem("notation.hitSound") !== "0");
  const grid = useRef<HTMLDivElement | null>(null);
  // 들을 범위: 끌어 고른 마디들, 아니면 띄운 마디 전부
  const ranged = !!sel && sel.to > sel.from;
  const hearFrom = ranged ? sel!.from : top;
  const hearTo = ranged ? sel!.to : top + shown.length - 1;
  const preview = useDrumPreview({
    measures: sel && nt ? nt.measures.slice(hearFrom - 1, hearTo) : [],
    bpm: (i) => (bars[hearFrom - 1 + i]?.bpm || map?.bpm || nt?.tempo || 120),
    active: editing,
    speed,
    song: song && bars[hearTo - 1] ? { engine, startOf: (i) => bars[Math.min(bars.length, hearFrom + i) - 1].start } : null,
    releaseRate: engine.setRate,
    // 매 화면마다 편집기를 다시 그리지 않게 지금 칸 표시만 직접 바꾼다
    onTick: (at) => {
      const now = at ? grid.current?.querySelector(`[data-m="${hearFrom + at.i}"]`) : null;
      grid.current?.querySelectorAll("[data-now]").forEach((el) => now?.contains(el) || el.removeAttribute("data-now"));
      now?.querySelectorAll<HTMLElement>("[data-t0]").forEach((el) => {
        const on = at!.tick >= Number(el.dataset.t0) && at!.tick < Number(el.dataset.t1);
        if (on !== el.hasAttribute("data-now")) el.toggleAttribute("data-now", on);
      });
    },
  });
  // 듣는 중에 다른 마디를 고르면 그 마디를, 편집 칸이 닫히면 멈춘다
  const previewOn = editing && !!sel && !draw;
  useEffect(() => {
    if (!preview.playing) return;
    if (previewOn) preview.start();
    else preview.stop();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [previewOn, hearFrom, hearTo, speed, song]);

  // 키보드: ← → 마디 이동, Ctrl+Z / Ctrl+Y
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement)?.closest("input, select, textarea")) return;
      if (!nt || !editing) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") {
        e.preventDefault();
        const p = undo.current.pop();
        if (p) {
          redo.current.push(nt);
          setNt(p);
          setDirty(true);
        }
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "y") {
        e.preventDefault();
        const p = redo.current.pop();
        if (p) {
          undo.current.push(nt);
          setNt(p);
          setDirty(true);
        }
      } else if (sel && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
        const left = e.key === "ArrowLeft";
        const n = Math.max(1, Math.min(nt.measures.length, sel.from + (left ? -1 : 1)));
        // 띄운 범위를 벗어나면 앞뒤 묶음으로 넘긴다
        go(n, n < top ? Math.max(1, top - view) : n >= top + view ? n : top);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [nt, sel, editing]);

  // 악보 편집 단추로 열었으면 바로 편집 모드 (음표 악보가 없으면 빈 악보를 만들어서)
  const started = useRef(false);
  useEffect(() => {
    if (!inline || started.current || nt === undefined || !canEdit) return;
    started.current = true;
    if (nt === null && original) createEmpty();
    else if (nt) setEditing(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inline, nt, canEdit]);

  if (nt === undefined) return null;
  // 원본 악보가 있으면 음표 악보 없이 시작한다 — 고칠 마디만 채운다 (빈 악보는 처음 편집할 때 만든다)
  if (nt === null && original)
    return (
      <div className="panel">
        <div className="actions" style={{ marginTop: 0, marginBottom: 8 }}>
          <h2 style={{ margin: 0 }}>악보 편집</h2>
          <span className="meta">원본 악보에서 고칠 마디만 칸 편집·손그림으로 고칩니다. 고친 마디만 원본 위에 덮어 그립니다.</span>
          <span style={{ flex: 1 }} />
          {canEdit && (
            <button className="ghost" onClick={createEmpty} disabled={!bars.length}>✏ 편집</button>
          )}
        </div>
        <ScoreSheet score={score!} bar={bar} loop={null} onPickBar={onSeek} />
      </div>
    );
  if (nt === null)
    return (
      <div className="panel">
        <div className="actions" style={{ marginTop: 0 }}>
          <h2 style={{ margin: 0 }}>악보 편집</h2>
          <span className="meta">편집 가능한 악보가 없습니다. ✨ AI 악보로 만들거나, 빈 악보에서 직접 적을 수 있습니다.</span>
          <span style={{ flex: 1 }} />
          {canEdit && (
            <button className="ghost" onClick={createEmpty} disabled={!bars.length}>
              빈 악보 만들기 ({bars.length}마디)
            </button>
          )}
        </div>
      </div>
    );

  const n = sel?.from ?? 0;
  // 그리기 범위: 고른 마디들, 또는 그 마디가 있는 줄 전체 (8마디까지)
  const drawRange = (s: { from: number; to: number }, line: boolean) => {
    let ln = line ? lines.find(([a, b]) => s.from >= a && s.from <= b) : undefined;
    if (line && original) {
      const sys = (b: number) => {
        const k = measureOfBar(score!, b);
        return k == null ? "" : `${score!.measures[k].page}:${score!.measures[k].system}`;
      };
      const me = sys(s.from);
      let a = s.from;
      let b = s.from;
      while (a > 1 && sys(a - 1) === me) a--;
      while (b < nt.measures.length && sys(b + 1) === me) b++;
      ln = [a, b];
    }
    const [a, b] = ln ?? [s.from, s.to];
    return { from: a, to: Math.min(b, a + 7, nt.measures.length) };
  };
  const pickBar = (b: number) => {
    setSel({ from: b, to: b });
    onSeek(b);
  };
  const ops = {
    copy: () => sel && setClip(nt.measures.slice(sel.from - 1, sel.to).map((m) => structuredClone(m))),
    paste: () => {
      if (!sel || !clip) return;
      const ms = nt.measures.slice();
      clip.forEach((m, i) => {
        if (sel.from - 1 + i < ms.length) ms[sel.from - 1 + i] = { ...structuredClone(m), section: ms[sel.from - 1 + i].section, edited: true };
      });
      change({ ...nt, measures: ms });
    },
    insert: (after: boolean) => {
      if (!sel) return;
      const at = after ? sel.to : sel.from - 1;
      const ref = nt.measures[Math.min(nt.measures.length - 1, at)] ?? emptyMeasure();
      const ms = nt.measures.slice();
      ms.splice(at, 0, { ...emptyMeasure(ref.beats, ref.unit, ref.steps), edited: true });
      change({ ...nt, measures: ms });
      setSel({ from: at + 1, to: at + 1 });
    },
    remove: async () => {
      if (!sel || nt.measures.length <= sel.to - sel.from + 1) return;
      const cnt = sel.to - sel.from + 1;
      if (!(await confirmBox({ title: "마디 삭제", message: `${sel.from}${cnt > 1 ? `~${sel.to}` : ""}마디를 지웁니다. 뒤 마디 번호가 당겨집니다 — 송 맵과 마디 수가 달라질 수 있습니다.`, okText: "삭제", danger: true })))
        return;
      const ms = nt.measures.slice();
      ms.splice(sel.from - 1, cnt);
      change({ ...nt, measures: ms });
      setSel({ from: Math.min(sel.from, ms.length), to: Math.min(sel.from, ms.length) });
    },
    // 고친 표시만 지운다 — 원본 악보에서 이 마디는 다시 원본 그림으로 보인다
    revert: () => {
      if (!sel) return;
      update((prev) => {
        const ms = prev.measures.slice();
        for (let k = sel.from; k <= sel.to; k++) if (ms[k - 1]) ms[k - 1] = { ...ms[k - 1], edited: false };
        return { ...prev, measures: ms };
      });
    },
    simile: () => {
      if (!sel || sel.from < 2) return;
      editMeasure(sel.from, (m) => {
        const prev = nt.measures[sel.from - 2];
        return m.simile ? { ...m, simile: false } : { ...structuredClone(prev), simile: true, section: m.section };
      });
    },
  };

  const addLane = (
    <div className="ntrow">
      <div className="ntlane" />
      <select
        className="ntadd"
        value=""
        onChange={(e) => e.target.value && setExtraLanes((v) => [...v, e.target.value as Lane])}
      >
        <option value="">+ 악기</option>
        {LANES.filter((l) => !lanesShown.includes(l.key)).map((l) => (
          <option key={l.key} value={l.key}>
            {l.label}
          </option>
        ))}
      </select>
    </div>
  );

  // 마디 하나의 칸. 박마다 블록 — 블록마다 나누기(16분·셋잇단…)를 따로 고른다
  const gridOf = (bn: number) => {
    const m0 = nt.measures[bn - 1];
    if (!m0) return null;
    const editCell = (f: (m: NMeasure) => NMeasure) => {
      if (view > 1) go(bn);
      editMeasure(bn, f);
    };
    return (
                    <div className="ntgrid" data-m={bn} style={{ ["--beats" as string]: m0.beats }}>
            <div className="ntrow ntdivs">
              <div className="ntlane">박</div>
              {Array.from({ length: m0.beats }, (_, b) => {
                const d = beatDiv(m0, b);
                const nextD = BEAT_DIVS[(BEAT_DIVS.indexOf(d as (typeof BEAT_DIVS)[number]) + 1) % BEAT_DIVS.length];
                return (
                  <button
                    key={b}
                    className={`ghost ntdiv${d === 3 || d === 6 ? " trip" : ""}`}
                    onClick={() => editCell( (m) => setBeatDiv(m, b, nextD))}
                    title={`${b + 1}박: ${BEAT_DIV_LABEL[d] ?? d} — 누르면 ${BEAT_DIV_LABEL[nextD]}`}
                  >
                    {b + 1}박 · {BEAT_DIV_LABEL[d] ?? d}
                  </button>
                );
              })}
            </div>
            {lanesShown.map((lane) => (
              <div key={lane} className={`ntrow${FEET.includes(lane) ? " feet" : ""}`}>
                <button
                  className="ntlane"
                  title={`${LANES.find((l) => l.key === lane)?.label} — 누르면 소리`}
                  onClick={() => preview.hit(lane, "x")}
                >
                  {LANES.find((l) => l.key === lane)?.short}
                </button>
                {Array.from({ length: m0.beats }, (_, b) => {
                  const d = beatDiv(m0, b);
                  const B = beatTicks(m0);
                  return (
                    <div key={b} className="ntbeat">
                      {Array.from({ length: d }, (_, k) => {
                        const tick = b * B + (k * B) / d;
                        const idx = tick / stepTicks(m0);
                        const c = Number.isInteger(idx) ? m0.lanes[lane]?.[idx] ?? "-" : "-";
                        // 누르면 가장 잘게 나눈 마디에서 고치고, 다시 줄인다 (박마다 다른 나누기가 담기게)
                        const put = (f: (now: string) => string) => {
                          // 되풀이해 듣는 중이면 곧 그 자리에서 들린다
                          if (hitSound && !preview.playing && f(c) !== "-") preview.hit(lane, f(c));
                          editCell( (m) => {
                            const fm = toFine(m);
                            const i = Math.round(tick / stepTicks(fm));
                            return compact(setCell(fm, lane, i, f(fm.lanes[lane]?.[i] ?? "-")));
                          });
                        };
                        return (
                          <button
                            key={k}
                            data-t0={tick}
                            data-t1={tick + B / d}
                            className={`ntcell${c !== "-" ? " hit" : ""}${k === 0 ? " beat" : ""}`}
                            onClick={() =>
                              put((now) => {
                                const want = "o+c".includes(tool) && lane !== "hh" ? "x" : tool;
                                return now === want ? "-" : want;
                              })
                            }
                            onContextMenu={(e) => {
                              e.preventDefault();
                              put((now) => nextSymbol(lane, now));
                            }}
                          >
                            {c === "-" ? "" : symText(c)}
                          </button>
                        );
                      })}
                    </div>
                  );
                })}
              </div>
            ))}
            {view === 1 && addLane}
          </div>
    );
  };

  // 원본 악보와 고친 모양을 나란히 (원본 악보가 있을 때)
  const compareOf = (b: number, maxH: string) => {
    const k = original ? measureOfBar(score!, b) : null;
    const m = nt.measures[b - 1];
    if (k == null || !m) return null;
    const sm = score!.measures[k];
    const h = sm.bot - sm.top;
    const pa = (sm.x1 - sm.x0 - h * 0.12) / (h * PATCH_SPAN);
    return (
      <div className="measure-compare">
        <div>
          <div className="meta">원본</div>
          <ScoreCrop score={score!} mi={k} maxH={maxH} />
        </div>
        <div>
          <div className="meta">
            {view > 1
              ? m.edited ? "고친 모양" : "아직 안 고침"
              : m.edited ? "고친 모양 (원본 위에 이렇게 덮입니다)" : "고친 모양 — 아직 안 고침 (원본 그대로 보입니다)"}
          </div>
          <div className="ink-zoom-box patch-preview" style={{ width: `min(100%, calc(${maxH} * ${pa}))`, aspectRatio: `${pa}` }}>
            <MeasurePatch m={m} aspect={pa} deco={patchDeco(score!, k, nt, b)} />
          </div>
        </div>
      </div>
    );
  };

  const editorBody = editing && cur && canEdit && (draw ? (
          <DrawPad
            key={`${draw.from}-${draw.to}`}
            jobId={job.id}
            firstBar={draw.from}
            measures={nt.measures.slice(draw.from - 1, draw.to)}
            onClose={() => setDraw(null)}
            onApply={(ms) => {
              update((prev) => {
                const all = prev.measures.slice();
                ms.forEach((m, i) => {
                  const k = draw.from - 1 + i;
                  if (k < all.length) all[k] = { ...all[k], steps: m.steps, lanes: m.lanes, simile: false, edited: true };
                });
                return { ...prev, measures: all };
              });
              setSel({ from: draw.from, to: draw.to });
              setDraw(null);
            }}
          />
        ) : (
        <div className="nted">
          {original && (reading?.bar === n || readNote?.bar === n) && (
            <div className="meta read-note">{reading?.bar === n ? `원본에서 읽는 중… ${reading.sec}초` : readNote?.text}</div>
          )}
          {!cur.edited && Object.keys(cur.lanes).length > 0 && !decided.has(n) && reading?.bar !== n && (
            <div className="actions start-pick">
              <span className="meta">이 마디는 아직 안 고쳤습니다 — 들어 있는 음표로 시작할까요?</span>
              <button className="ghost" onClick={() => setDecided((d) => new Set(d).add(n))}>들어 있는 음표로 시작</button>
              <button
                className="ghost"
                onClick={() => {
                  editMeasure(n, (m) => ({ ...emptyMeasure(m.beats, m.unit, m.steps), section: m.section }));
                  setDecided((d) => new Set(d).add(n));
                }}
              >
                비우고 새로
              </button>
            </div>
          )}
          <div className="actions" style={{ marginTop: 0 }}>
            <button className="ghost" onClick={() => go(Math.max(1, top - view), Math.max(1, top - view))} disabled={top <= 1} aria-label="앞으로">◀</button>
            <b>
              {view > 1 ? top : sel!.from}
              {view > 1 ? (shown.length > 1 ? `~${top + shown.length - 1}` : "") : ranged ? `~${sel!.to}` : ""}마디
            </b>
            <button className="ghost" onClick={() => go(top + view, top + view)} disabled={top + view > nt.measures.length} aria-label="뒤로">▶</button>
            <label className="inline">
              보기
              <select
                value={view}
                onChange={(e) => {
                  setView(Number(e.target.value));
                  localStorage.setItem("notation.view", e.target.value);
                }}
              >
                {VIEWS.map((v) => (
                  <option key={v} value={v}>{v}마디</option>
                ))}
              </select>
            </label>
            <button
              className={`ghost${preview.playing ? " on" : ""}`}
              onClick={() => (preview.playing ? preview.stop() : preview.start())}
              title="고른(띄운) 마디의 칸을 드럼 소리로 되풀이해 들려줍니다. 듣는 동안 고치면 바로 바뀝니다"
            >
              {preview.waiting ? "■ 준비 중…" : preview.playing ? "■ 멈추기" : "🥁 미리 듣기"}
            </button>
            <label className="inline">
              <select value={speed} onChange={(e) => setSpeed(Number(e.target.value))} aria-label="미리 듣기 빠르기">
                {[1, 0.75, 0.5].map((v) => (
                  <option key={v} value={v}>{v * 100}%</option>
                ))}
              </select>
            </label>
            <label className="inline" title={canSong ? undefined : "드럼 스템과 송 맵이 있는 곡에서 쓸 수 있습니다"}>
              <select
                value={song ? "song" : "drums"}
                disabled={!canSong}
                aria-label="미리 듣기 소리"
                onChange={(e) => {
                  setWithSong(e.target.value === "song");
                  localStorage.setItem("notation.withSong", e.target.value === "song" ? "1" : "0");
                }}
              >
                <option value="drums">악보 드럼만</option>
                <option value="song">곡 (드럼 빼고) + 악보 드럼</option>
              </select>
            </label>
            {preview.err && <span className="err">{preview.err}</span>}
            <button className="ghost" onClick={() => { preview.stop(); onPlayFrom(n); }} title="곡을 이 마디부터 재생 (예비박)">▶ 여기서 재생</button>
            <span style={{ flex: 1 }} />
            <button className="ghost" onClick={() => setDraw(drawRange(sel!, false))} title="펜으로 그려서 AI 가 읽기 (고른 마디들)">
              {sel!.to > sel!.from ? `✍ 그리기 (${Math.min(8, sel!.to - sel!.from + 1)}마디)` : "✍ 이 마디"}
            </button>
            {original && (
              <button className="ghost" onClick={() => void readFromScore(n)} disabled={!!reading}
                title="원본 악보의 이 마디를 AI 가 읽어 칸을 채웁니다 (지금 칸은 바뀝니다, 저장 전까지 파일은 그대로)">
                🖼 원본에서 읽기
              </button>
            )}
            <button className="ghost" onClick={() => setDraw(drawRange(sel!, true))} title="이 마디가 있는 줄 전체를 펜으로">
              ✍ 이 줄
            </button>
            <button className="ghost" onClick={() => setSel(null)} aria-label="닫기" title="닫기">✕</button>
            <span className="meta">|</span>
            {view > 1 && <b className="nt-target">{ranged ? `${sel!.from}~${sel!.to}` : n}마디</b>}
            <label className="inline">
              박자
              <select
                value={`${cur.beats}/${cur.unit}`}
                onChange={(e) => {
                  const [b, u] = e.target.value.split("/").map(Number);
                  editMeasure(n, (m) => changeMeter(m, b, u));
                }}
              >
                {["2/4", "3/4", "4/4", "5/4", "6/4", "7/4", "3/8", "5/8", "6/8", "7/8", "9/8", "12/8", "1/4"].map((v) => (
                  <option key={v}>{v}</option>
                ))}
              </select>
            </label>
            <label className="inline">
              칸
              <select value={cur.steps} onChange={(e) => editMeasure(n, (m) => resample(m, Number(e.target.value)))}>
                {stepChoices(cur).map((c) => (
                  <option key={c.steps} value={c.steps}>
                    {c.label} ({c.steps})
                  </option>
                ))}
              </select>
            </label>
            <label className="inline">
              구간
              <input
                style={{ width: 110 }}
                value={cur.section ?? ""}
                placeholder="(이어짐)"
                onChange={(e) => editMeasure(n, (m) => ({ ...m, section: e.target.value || undefined }))}
              />
            </label>
          </div>

          <div className={`actions nt-syms${view > 1 ? " stick" : ""}`} style={{ marginTop: 4 }}>
            <span className="meta">넣을 기호</span>
            {["x", ">", "g", "f", "o", "+", "c", "1", "2", "3", "z", "-"].map((s) => (
              <button key={s} className={`ghost sym${tool === s ? " on" : ""}`} onClick={() => setTool(s)} title={SYM_LABEL[s]}>
                {s === "-" ? "⌫" : symText(s)} <span className="meta">{SYM_LABEL[s]}</span>
              </button>
            ))}
            <label className="inline">
              <input
                type="checkbox"
                checked={hitSound}
                onChange={(e) => {
                  setHitSound(e.target.checked);
                  localStorage.setItem("notation.hitSound", e.target.checked ? "1" : "0");
                }}
              />
              찍을 때 소리
            </label>
          </div>

          <div ref={grid} className={view > 1 ? "nt-multi" : undefined}>
            {view > 1 ? (
              <>
              <div className="nt-blocks">
                {shown.map((b) => (
                  <div key={b} className={`nt-block${b >= sel!.from && b <= sel!.to ? " on" : ""}`}>
                    <button className="ghost nt-head" onClick={() => go(b)} title="이 마디를 고릅니다 — 박자·칸 나누기·복사 같은 단추가 이 마디에 적용됩니다">
                      <b>{b}</b>
                      <span className="meta">{nt.measures[b - 1].section ?? ""}{nt.measures[b - 1].simile ? " %" : ""}</span>
                    </button>
                    {compareOf(b, "14vh")}
                    {gridOf(b)}
                  </div>
                ))}
              </div>
                {addLane}
              </>
            ) : (
              gridOf(n)
            )}
          </div>

          <div className="actions" style={{ marginTop: 6 }}>
            <button className="ghost" onClick={ops.copy}>복사</button>
            <button className="ghost" onClick={ops.paste} disabled={!clip}>붙여넣기{clip ? ` (${clip.length})` : ""}</button>
            <button className="ghost" onClick={ops.simile} disabled={n < 2} title="앞 마디와 같게 (악보에 % 로)">
              {cur.simile ? "% 해제" : "% 앞 마디와 같게"}
            </button>
            <button className="ghost" onClick={() => ops.insert(false)}>앞에 마디 추가</button>
            <button className="ghost" onClick={() => ops.insert(true)}>뒤에 마디 추가</button>
            <button className="ghost" onClick={() => void ops.remove()}>마디 삭제</button>
            {original && cur.edited && (
              <button className="ghost" onClick={ops.revert} title="고친 표시를 지워 원본 그림으로 되돌립니다">원본으로</button>
            )}
            <span className="meta">칸을 누르면 고른 기호, 같은 기호면 지움 · 오른쪽 클릭은 기호 차례로 · ←→ 마디 · Ctrl+Z</span>
          </div>
          {n > 1 && !cur.simile && sameContent(cur, nt.measures[n - 2]) && (
            <div className="meta">앞 마디와 같습니다 — % 로 표시할 수 있습니다.</div>
          )}
        </div>
        ));

  return (
    <div className="panel">
      <div className="actions" style={{ marginTop: 0, marginBottom: 8 }}>
        <h2 style={{ margin: 0 }}>
          악보 편집 <span className="meta">{nt.measures.length}마디{nt.tempo ? ` · ♩=${nt.tempo}` : ""}</span>
        </h2>
        <span style={{ flex: 1 }} />
        {mismatch && <span className="err" title={mismatch}>⚠ 송 맵과 다름</span>}
        {editing && canEdit && map && (
          <button className="ghost" onClick={toMap} title="악보의 박자·구간 이름으로 송 맵 구간을 다시 만듭니다 (1마디 1박·BPM 은 그대로)">
            송 맵에 박자·구간 반영
          </button>
        )}
        {editing && (
          <button onClick={() => void save()} disabled={!dirty}>
            {dirty ? "저장" : "저장됨"}
          </button>
        )}
        {canEdit &&
          (editing ? (
            <button className="ghost" onClick={() => void endEdit()}>편집 끝</button>
          ) : (
            <button className="ghost" onClick={() => setEditing(true)}>✏ 편집</button>
          ))}
      </div>
      {msg && <div className="meta" style={{ marginBottom: 6 }}>{msg}</div>}

      {original ? (
        <ScoreSheet
          score={score!}
          notation={nt}
          bar={bar}
          loop={editing && sel ? sel : null}
          onPickBar={editing ? pickBar : onSeek}
          onSelect={editing ? (a, b) => setSel({ from: a, to: b }) : undefined}
        />
      ) : (
      <NotationView
        notation={nt}
        bar={bar}
        selected={editing ? sel : null}
        onPickBar={editing ? pickBar : onSeek}
        onSelect={editing ? (a, b) => setSel({ from: a, to: b }) : undefined}
        follow={!editing || !sel}
        onLines={setLines}
        popupBar={editing && cur && canEdit ? (draw ? draw.from : view > 1 ? top : sel!.from) : null}
        popup={editorBody}
      />
      )}
      {original && editorBody && createPortal(
        <div className="ink-zoom-back" onPointerDown={(e) => e.target === e.currentTarget && !draw && setSel(null)}>
          <div className={`ink-zoom measure-modal${view > 1 && !draw ? " wide" : ""}`}>
            {!draw && view === 1 && compareOf(sel!.from, "26vh")}
            {editorBody}
          </div>
        </div>,
        document.body,
      )}

      {editing && !cur && <div className="meta" style={{ marginTop: 6 }}>고칠 마디를 누르세요{original ? " — 원본과 고친 모양을 나란히 보며 칸 편집·✍ 그리기로 고칩니다" : ". 여러 마디를 끌어 고르면 복사·삭제를 한꺼번에"}.</div>}
      {!editing && canEdit && <div className="meta" style={{ marginTop: 6 }}>마디를 누르면 그 마디로 이동합니다. 고치려면 ✏ 편집.</div>}
    </div>
  );
}

function useMismatch(nt: Notation | null, bars: Bar[]): string | null {
  return useMemo(() => {
    if (!nt || !bars.length) return null;
    const bad: number[] = [];
    nt.measures.forEach((m, i) => {
      const b = bars[i];
      if (b && (b.beats_per_bar !== m.beats || b.beat_unit !== m.unit)) bad.push(i + 1);
    });
    if (!bad.length) return null;
    return `박자가 다른 마디: ${bad.slice(0, 12).join(", ")}${bad.length > 12 ? " …" : ""} — '송 맵에 박자·구간 반영' 으로 맞출 수 있습니다`;
  }, [nt, bars]);
}
