import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { api } from "../api";
import type { useAudioEngine } from "../hooks/useAudioEngine";
import type { ChordMap } from "../lib/chords";
import type { Notation } from "../lib/notation";
import { colorOf, sectionColors } from "../lib/sectionColors";
import { barAtTime } from "../lib/songmap";
import type { Bar, Job, ScoreData, ScoreList } from "../types";
import { AiScore } from "./AiScore";
import { ChordEditor } from "./ChordEditor";
import { ChordControls, useChords } from "./Chords";
import { Mixer, type Conduct, type MixerControl } from "./Mixer";
import { NotationView } from "./NotationView";
import { ScorePdfButton } from "./ScorePdfButton";
import { ScoreSheet, useBarDrag } from "./ScoreView";

type Engine = ReturnType<typeof useAudioEngine>;
type Region = { start: number; end: number };

/** 같은 이름이 이어지는 마디들 = 파트. 이름이 없는 앞부분은 빼고 이름 있는 것만. */
function partsOf(bars: Bar[]) {
  const out: { name: string; from: number; to: number }[] = [];
  let name = "";
  for (const b of bars) {
    if (b.name) name = b.name; // 이름이 빈 마디는 앞 이름이 이어진다
    const last = out[out.length - 1];
    if (last && last.name === name) last.to = b.bar;
    else if (name) out.push({ name, from: b.bar, to: b.bar });
  }
  return out;
}

/**
 * 구간 반복. 마디 범위(파트 버튼·마디 끌기) 또는 시각(송 맵 파형)으로 고른다.
 * 마디로 고른 것은 송 맵이 바뀌어도 그 마디를 따라간다.
 */
export function usePlayLoop(engine: Engine, bars: Bar[], duration: number, songId: string | null) {
  const mixer = useRef<MixerControl | null>(null);
  const [sel, setSel] = useState<{ from: number; to: number; label: string } | Region | null>(null);
  const region = useMemo<Region | null>(() => {
    if (!sel) return null;
    if ("start" in sel) return sel;
    const s = bars.find((b) => b.bar === sel.from)?.start;
    const e = bars.find((b) => b.bar === sel.to + 1)?.start ?? duration;
    return s != null && e - s > 0.3 ? { start: s, end: e } : null;
  }, [sel, bars, duration]);
  const range = useMemo(() => {
    if (!sel || !("start" in sel)) return sel;
    const from = barAtTime(bars, sel.start)?.bar ?? bars[0]?.bar;
    const to = barAtTime(bars, sel.end - 0.05)?.bar;
    return from != null && to != null ? { from, to, label: "" } : null;
  }, [sel, bars]);
  // engine 객체는 렌더마다 새로 만들어지므로 안정적인 setLoop 만 의존성에 둔다
  const setLoopFn = engine.setLoop;
  useEffect(() => setLoopFn(region), [region, setLoopFn]);
  useEffect(() => setSel(null), [songId]);
  return {
    mixer,
    region,
    range,
    clear: () => setSel(null),
    setRegion: (r: Region | null) => setSel(r),
    start: (from: number, to: number, label: string) => {
      setSel({ from, to, label });
      // 재생 중이면 새 반복의 시작으로 가서 예비박부터
      const s = bars.find((b) => b.bar === from)?.start;
      const e = bars.find((b) => b.bar === to + 1)?.start ?? duration;
      if (engine.playing && s != null) mixer.current?.playFrom(s, { start: s, end: e });
    },
  };
}

/**
 * 재생 화면 — 재생 · 플레이리스트 · 송 맵이 똑같이 쓴다.
 * 파트 반복 · 믹서 · 코드 · 악보(원본 → 음표 → 없으면 마디 칸). 마디를 누르면 그 마디로, 구간 반복을 켜면
 * 마디를 끌어 반복 구간을 고른다. ← → 로 한 마디씩 옮긴다.
 */
export function PlayView({
  job,
  engine,
  bars,
  duration,
  loop,
  onChanged,
  onAiDone,
  header,
  tools,
  sheetTools,
  sheet,
  autoStart,
  hideSheet = false,
  arrows = true,
  inMap = false,
  editChords = false,
  onEditChords,
  conduct,
}: {
  job: Job;
  engine: Engine;
  bars: Bar[];
  duration: number;
  loop: ReturnType<typeof usePlayLoop>;
  onChanged: () => void;
  /** AI 유튜브가 끝났을 때 (안 주면 onChanged) */
  onAiDone?: () => void;
  /** 맨 위 (곡 이름과 탭마다 다른 버튼) */
  header: ReactNode;
  /** 믹서와 악보 사이 (송 맵의 파형) */
  tools?: ReactNode;
  /** 악보 고르기·PDF 줄 대신 (송 맵의 악보 관리) */
  sheetTools?: ReactNode;
  /** 악보 자리에 대신 놓을 것 (송 맵의 악보 편집) */
  sheet?: ReactNode;
  autoStart?: number;
  hideSheet?: boolean;
  /** ← → 로 마디 옮기기 (악보 편집이 화살표를 쓰는 동안은 끈다) */
  arrows?: boolean;
  /** 송 맵인가 — 코드는 여기서만 고친다 */
  inMap?: boolean;
  editChords?: boolean;
  /** 코드 고치기 켜고 끄기 (송 맵), 또는 송 맵으로 가기 */
  onEditChords?: (on: boolean) => void;
  /** 합주 방의 조작 (예비박 설정도 방이 정한다) */
  conduct?: Conduct & { countIn: number; onCountIn: (n: number) => void };
}) {
  const [countIn, setCountIn] = useState(4);
  /** 합주에서 방장이 아닌 기기 — 따라가기만 한다 */
  const locked = !!conduct && !conduct.canControl;
  const parts = useMemo(() => partsOf(bars), [bars]);
  const now = barAtTime(bars, engine.time);
  const cur = now?.bar ?? 1;
  const seekBar = (b: number) => {
    const t = bars.find((x) => x.bar === b)?.start;
    if (t != null) engine.seek(t);
  };

  // ---------------- 코드 ----------------
  const chords = useChords(job, bars, duration);
  const editing = inMap && editChords && bars.length > 0 && !sheet && !hideSheet;
  const [picked, setPicked] = useState<number | null>(null);
  const selected = editing ? picked ?? cur : null;
  const { show, setShow } = chords;
  useEffect(() => {
    if (!editing) setPicked(null);
    else {
      setPicked(cur); // 재생이 흘러가도 고르던 마디에 머문다
      if (!show) setShow(true); // 고치는 동안은 보여야 한다
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editing, job.id]);
  /** 고칠 마디 고르기. 멈춰 있으면 재생 위치도 그 마디로 */
  const pickChordBar = (b: number) => {
    setPicked(b);
    if (!engine.playing) seekBar(b);
  };

  // ---------------- ← → : 한 마디씩 ----------------
  const stepBar = (d: 1 | -1) => {
    if (!bars.length) return;
    const last = bars[bars.length - 1].bar;
    if (selected != null) return pickChordBar(Math.max(1, Math.min(last, selected + d)));
    seekBar(Math.max(1, Math.min(last, now ? cur + d : 1)));
  };
  const stepRef = useRef(stepBar);
  stepRef.current = stepBar;
  useEffect(() => {
    if (!arrows || locked) return;
    // 마지막으로 마우스·손가락으로 누른 요소. :focus-visible 은 키를 누르는 순간 켜져서 구별에 못 쓴다
    let pressed: EventTarget | null = null;
    const onDown = (e: PointerEvent) => { pressed = e.target; };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Tab") pressed = null;
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
      if (document.querySelector(".dlg-back, .ink-zoom-back")) return;
      const el = (e.target as HTMLElement | null)?.closest?.<HTMLElement>("input, select, textarea, [contenteditable]");
      if (el) {
        // 마우스로 움직인 볼륨·재생 막대는 초점이 남아 있다 — 그때는 막대가 아니라 마디를 옮긴다.
        // Tab 으로 막대에 왔으면 막대를 움직이게 둔다
        if (!(el instanceof HTMLInputElement && el.type === "range" && el === pressed)) return;
        el.blur();
      }
      e.preventDefault();
      stepRef.current(e.key === "ArrowLeft" ? -1 : 1);
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("pointerdown", onDown, true);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("pointerdown", onDown, true);
    };
  }, [arrows, locked]);

  // 마디를 끌어 반복 구간 고르기는 구간 반복이 켜져 있을 때만 — 꺼져 있으면 악보를 자유롭게 밀고 넘긴다
  const dragBars = loop.region && !editing && !locked ? (a: number, b: number) => loop.start(a, b, "") : undefined;
  const pickBar = editing ? pickChordBar : seekBar;

  // ---------------- 연결된 악보 ----------------
  const [score, setScore] = useState<ScoreData | null>(null);
  const scoreJob = job.files.some((f) => f.rel === "score.pdf") ? job.id : null;
  // 악보를 바꾸면(같은 곡에 새 PDF) 다시 받는다 — 곡 id 만 보면 예전 악보가 계속 보였다
  const scoreSig = job.files.find((f) => f.rel === "score.pdf")?.mtime ?? null;
  // 이 곡에 올린 악보 목록 (둘 이상이면 위에서 고른다)
  const [scoreList, setScoreList] = useState<ScoreList | null>(null);
  useEffect(() => {
    let alive = true;
    setScoreList(null);
    setScore(null);
    if (scoreJob) {
      api.scores(scoreJob).then((l) => alive && setScoreList(l)).catch(() => {});
      api.score(scoreJob).then((s) => alive && setScore(s)).catch(() => {});
    }
    return () => {
      alive = false;
    };
  }, [scoreJob, scoreSig]);
  const pickScore = async (sid: string) => {
    try {
      const r = await api.activateScore(job.id, sid);
      setScoreList(r.scores);
      setScore(r.score);
      onChanged();
    } catch {
      /* 목록은 다음 갱신 때 다시 맞춰진다 */
    }
  };

  // 음표 악보: 원본 악보(PDF·영상 악보 그림)가 있으면 고친 마디만 원본 위에 덮어 그린다. 원본이 없을 때만 통째로 그린다
  const [notation, setNotation] = useState<Notation | null>(null);
  const notationSig = job.files.find((f) => f.rel === "_notation.json")?.mtime ?? null;
  useEffect(() => {
    let alive = true;
    setNotation(null);
    if (notationSig != null) api.notation(job.id).then((n) => alive && setNotation(n)).catch(() => {});
    return () => {
      alive = false;
    };
  }, [job.id, notationSig]);

  // 고른 마디가 보이게. 송 맵으로 막 넘어왔으면 악보가 온 뒤에 한 번 더
  useEffect(() => {
    if (picked == null) return;
    const t = window.setTimeout(
      () => document.querySelector(`[data-bar="${picked}"]`)?.scrollIntoView({ block: "nearest", behavior: "smooth" }),
      50,
    );
    return () => window.clearTimeout(t);
  }, [picked, score, notation, chords.found]);

  const colors = sectionColors(bars);
  const hasOriginal = !!score && score.measures.length > 0;
  return (
    <>
      <div className="panel">
        {header}
        <AiScore job={job} onChanged={onAiDone ?? onChanged} />

        {parts.length > 0 && (
          <div className="parts">
            <span className="meta">파트 반복</span>
            {parts.map((p) => {
              const on = loop.range?.from === p.from && loop.range?.to === p.to;
              const c = colorOf(colors, p.name);
              return (
                <button
                  key={`${p.from}`}
                  className={`ghost part${on ? " on" : ""}`}
                  disabled={locked}
                  style={c && !on ? { borderLeft: `4px solid ${c}` } : undefined}
                  onClick={() => (on ? loop.clear() : loop.start(p.from, p.to, p.name))}
                  title={`${p.from}~${p.to}마디${on ? " — 누르면 해제" : ""}`}
                >
                  {p.name}
                </button>
              );
            })}
          </div>
        )}
        <div className="loopinfo meta">
          {loop.range && loop.region ? (
            <>
              반복: {loop.range.label && <b>{loop.range.label}</b>} {loop.range.from}~{loop.range.to}마디
              {!locked && <button className="ghost" onClick={loop.clear}>반복 해제</button>}
            </>
          ) : locked ? (
            "재생·이동·속도·음소거·솔로는 방을 연 사람이 정합니다. 볼륨만 내 기기에 따로 적용됩니다"
          ) : (
            "마디를 누르거나 ← → 키로 이동 · 구간 반복을 켜면 마디를 끌어 반복 구간을 고를 수 있습니다"
          )}
        </div>

        <Mixer
          engine={engine}
          bars={bars}
          jobId={job.id}
          onChanged={onChanged}
          showRate
          loopButton={{
            on: !!loop.region,
            region: loop.region,
            title: loop.region ? "반복 해제" : "지금 마디가 속한 파트를 반복합니다",
            onToggle: () => {
              if (loop.region) return loop.clear();
              const p = parts.find((x) => x.from <= cur && cur <= x.to);
              if (p) loop.start(p.from, p.to, p.name);
              // 구간 이름이 없는 곳(첫 마디 앞 등)은 지금 마디부터 4마디 — 켠 뒤 마디를 끌어 바꾸면 된다
              else if (bars.length) loop.start(cur, Math.min(bars[bars.length - 1].bar, cur + 3), "");
            },
          }}
          control={loop.mixer}
          countIn={conduct?.countIn ?? countIn}
          onCountInChange={conduct?.onCountIn ?? setCountIn}
          conduct={conduct}
          autoStart={autoStart}
        />
      </div>

      {tools}
      {sheetTools}
      {!hideSheet && !sheet && bars.length > 0 && (
        <ChordControls ch={chords} editing={editing} inMap={inMap} onEdit={onEditChords && (() => onEditChords(!editing))} />
      )}
      {!hideSheet && !sheetTools && hasOriginal && (
        <div className="actions sheet-switch">
          {scoreList && scoreList.items.length > 1 && (
            <>
              <span className="meta">악보</span>
              <select className="score-pick" value={scoreList.active ?? ""} onChange={(e) => void pickScore(e.target.value)}>
                {scoreList.items.map((it) => (
                  <option key={it.id} value={it.id}>
                    {it.name} ({it.measures}마디)
                  </option>
                ))}
              </select>
            </>
          )}
          <ScorePdfButton jobId={job.id} name={job.folder ?? job.title ?? "악보"} />
        </div>
      )}
      {sheet ? (
        sheet
      ) : hideSheet ? null : notation && !hasOriginal ? (
        <NotationView
          notation={notation}
          paged
          score={score}
          bar={cur}
          loop={loop.range}
          selected={selected != null ? { from: selected, to: selected } : null}
          onPickBar={pickBar}
          onSelect={dragBars}
          chords={chords.map}
        />
      ) : score && hasOriginal ? (
        <ScoreSheet
          jobId={job.id}
          notation={notation}
          score={score}
          bar={cur}
          loop={loop.range}
          selected={selected}
          onPickBar={pickBar}
          onSelect={dragBars}
          chords={chords.map}
        />
      ) : bars.length > 0 ? (
        <BarGrid
          bars={bars}
          cur={cur}
          loop={loop.range}
          colors={colors}
          selected={selected}
          onPickBar={pickBar}
          onSelect={dragBars}
          chords={chords.map}
        />
      ) : (
        <div className="empty">송 맵이 없어 마디를 모릅니다. 송 맵에서 1마디 1박과 BPM 을 잡아 주세요.</div>
      )}
      {editing && selected != null && (
        <>
          <ChordEditor
            key={job.id}
            bars={bars}
            duration={duration}
            chords={chords.all ?? {}}
            bar={selected}
            onBar={pickChordBar}
            onEdit={chords.edit}
            playing={engine.playing}
            onPlay={(b) => {
              const t = bars.find((x) => x.bar === b)?.start;
              if (t != null) loop.mixer.current?.playFrom(t, null);
            }}
            onClose={() => onEditChords?.(false)}
          />
          <div className="chord-dock-room" />
        </>
      )}
    </>
  );
}

/** 악보가 없을 때: 마디 칸. 구간 이름이 바뀌는 곳에서 줄을 바꾸고 구간 색을 칠한다. */
function BarGrid({
  chords,
  selected,
  bars,
  cur,
  loop,
  colors,
  onPickBar,
  onSelect,
}: {
  /** 마디 칸에 같이 적을 코드 */
  chords?: ChordMap | null;
  /** 코드를 고치려고 고른 마디 */
  selected?: number | null;
  bars: Bar[];
  cur: number;
  loop: { from: number; to: number } | null;
  colors: Map<string, string>;
  onPickBar: (bar: number) => void;
  onSelect?: (a: number, b: number) => void;
}) {
  const drag = useBarDrag(onSelect ?? (() => {}), onPickBar);
  const groups = useMemo(() => {
    const out: { name: string; bars: Bar[] }[] = [];
    let name = "";
    for (const b of bars) {
      const changed = !!b.name && b.name !== name;
      if (b.name) name = b.name;
      if (changed || !out.length) out.push({ name, bars: [b] });
      else out[out.length - 1].bars.push(b);
    }
    return out;
  }, [bars]);
  const lo = drag.sel ? Math.min(drag.sel.a, drag.sel.b) : 0;
  const hi = drag.sel ? Math.max(drag.sel.a, drag.sel.b) : -1;
  return (
    <div className={`panel bargrid${chords ? " with-chords" : ""}${onSelect ? " selecting" : ""}`} {...(onSelect ? drag.props : {})}>
      {groups.map((g) => (
        <div key={g.bars[0].bar} className="bargroup">
          <div className="meta bargroup-name" style={{ color: colorOf(colors, g.name) ?? undefined }}>
            {g.name || "—"}
          </div>
          <div className="barcells">
            {g.bars.map((b) => (
              <div
                key={b.bar}
                data-bar={b.bar}
                className={`barcell${b.bar === cur ? " on" : ""}${loop && b.bar >= loop.from && b.bar <= loop.to ? " inloop" : ""}${b.bar >= lo && b.bar <= hi ? " picking" : ""}${b.bar === selected ? " editing" : ""}`}
                title={`${b.bar}마디 (${b.beats_per_bar}/${b.beat_unit})`}
                onClick={onSelect ? undefined : () => onPickBar(b.bar)}
              >
                {b.bar}
                {chords && (
                  <b className="barcell-chord">
                    {(chords[b.bar] ?? []).map((c, i) => (
                      <span key={i}>{c || "–"}</span>
                    ))}
                  </b>
                )}
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}
