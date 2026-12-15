import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { ask, confirmBox } from "../lib/dialog";
import { api } from "../api";
import { useMe } from "../lib/me";
import type { NMeasure, Notation } from "../lib/notation";
import type { ScoreData, ScoreList, ScoreMeasure } from "../types";
import { ChordLabel } from "./Chords";
import type { ChordMap } from "../lib/chords";
import { clipBetween, findSeams, straightSeams, type Seam } from "../lib/scoreCut";
import { INK_COLORS, InkLayer, InkZoom, useScoreInk, type InkTool } from "./ScoreInk";

/** 한 번에 보여줄 마디 수. 지금 마디가 든 4마디 묶음 + 다음 4마디라 늘 앞이 보인다. */
const BLOCK = 4;
const SHOW = 8;

/** 음원 마디 번호 → 악보 마디(0부터). 반복 기호가 있으면 order 가 순서를 정한다. */
export function measureOfBar(score: ScoreData, bar: number): number | null {
  const n = score.order ? score.order[bar - 1] : bar;
  return n && n >= 1 && n <= score.measures.length ? n - 1 : null;
}

const imgCache = new Map<string, HTMLImageElement>();
function useImage(url: string | null) {
  // 다 받은 그림만 처음부터 쓴다. 받는 중인 것을 미리 쥐고 있으면 load 때 같은 객체라
  // 상태가 안 바뀌어 다시 그리지 않는다 — 쪽이 넘어가는 순간 줄이 빈 채로 남았다.
  const [img, setImg] = useState<HTMLImageElement | null>(() => {
    const hit = url ? imgCache.get(url) : undefined;
    return hit?.complete ? hit : null;
  });
  useEffect(() => {
    if (!url) return setImg(null);
    const hit = imgCache.get(url);
    if (hit?.complete) return setImg(hit);
    const im = hit ?? new Image();
    if (!hit) {
      im.src = url;
      imgCache.set(url, im);
    }
    const done = () => setImg(im);
    im.addEventListener("load", done);
    return () => im.removeEventListener("load", done);
  }, [url]);
  return img;
}

interface Row {
  page: number;
  /** 이 줄에 보이는 악보 마디들 (0부터) */
  idx: number[];
  /** 음원 마디 번호 (idx 와 같은 순서) */
  bars: number[];
}

/**
 * 악보 8마디 보기. 페이지 이미지에서 해당 줄을 잘라 붙인다.
 * 지금 마디는 강조하고, 마디를 누르면 그 마디로 이동한다.
 */
export function ScoreView({
  score,
  bar,
  onPickBar,
}: {
  score: ScoreData;
  /** 지금 음원 마디 (첫 마디 전이면 1) */
  bar: number;
  onPickBar?: (bar: number) => void;
}) {
  const start = Math.floor((Math.max(1, bar) - 1) / BLOCK) * BLOCK + 1;
  const rows = useMemo(() => {
    const out: Row[] = [];
    for (let b = start; b < start + SHOW; b++) {
      const k = measureOfBar(score, b);
      if (k == null) continue;
      const m = score.measures[k];
      const last = out[out.length - 1];
      const prev = last ? score.measures[last.idx[last.idx.length - 1]] : null;
      // 같은 줄에서 바로 이어지는 마디만 한 덩어리로 (반복으로 되돌아가면 새 덩어리)
      if (last && prev && prev.page === m.page && prev.system === m.system && last.idx[last.idx.length - 1] + 1 === k) {
        last.idx.push(k);
        last.bars.push(b);
      } else out.push({ page: m.page, idx: [k], bars: [b] });
    }
    return out;
  }, [score, start]);

  // 줄 폭 기준: 가장 넓은 보표 줄
  const fullW = useMemo(
    () => Math.max(1, ...score.measures.map((m) => m.sys_x1 - m.sys_x0)),
    [score],
  );

  if (!rows.length) return <div className="empty">이 마디에 해당하는 악보가 없습니다.</div>;
  return (
    <div className="score">
      {rows.map((r) => (
        <ScoreRow
          key={`${r.page}:${r.idx[0]}`}
          url={api.fileUrl(score.page_urls[r.page])}
          page={score.pages[r.page]}
          ms={r.idx.map((k) => score.measures[k])}
          bars={r.bars}
          cur={bar}
          fullW={fullW}
          onPickBar={onPickBar}
        />
      ))}
    </div>
  );
}

function ScoreRow({
  url,
  page,
  ms,
  bars,
  cur,
  fullW,
  onPickBar,
}: {
  url: string;
  page: { w: number; h: number };
  ms: ScoreMeasure[];
  bars: number[];
  cur: number;
  fullW: number;
  onPickBar?: (bar: number) => void;
}) {
  const img = useImage(url);
  const cv = useRef<HTMLCanvasElement | null>(null);
  const first = ms[0];
  const last = ms[ms.length - 1];
  // 줄의 첫 마디면 음자리표·마디 번호까지 보이게 왼쪽 여백을 둔다
  const startsLine = Math.abs(first.x0 - first.sys_x0) < 1;
  const cx0 = startsLine ? Math.max(0, first.sys_x0 - 14) : first.x0 - 3;
  const cx1 = Math.min(page.w, last.x1 + 3);
  const cy0 = first.y0;
  const cy1 = first.y1;
  const cw = cx1 - cx0;
  const ch = cy1 - cy0;

  useEffect(() => {
    const c = cv.current;
    if (!c || !img) return;
    const s = img.naturalWidth / page.w;
    c.width = Math.round(cw * s);
    c.height = Math.round(ch * s);
    const g = c.getContext("2d");
    if (!g) return;
    g.fillStyle = "#fff";
    g.fillRect(0, 0, c.width, c.height);
    g.drawImage(img, cx0 * s, cy0 * s, cw * s, ch * s, 0, 0, c.width, c.height);
  }, [img, cx0, cy0, cw, ch, page.w]);

  const staffH = first.bot - first.top;
  return (
    <div className="score-row" style={{ width: `${Math.min(100, (cw / fullW) * 100)}%` }}>
      <div className="score-crop" style={{ aspectRatio: `${cw} / ${ch}` }}>
        <canvas ref={cv} />
        {ms.map((m, i) => {
          const on = bars[i] === cur;
          return (
            <button
              key={i}
              type="button"
              className={`score-bar${on ? " on" : ""}`}
              title={`${bars[i]}마디로 이동`}
              onClick={() => onPickBar?.(bars[i])}
              style={{
                left: `${((m.x0 - cx0) / cw) * 100}%`,
                width: `${((m.x1 - m.x0) / cw) * 100}%`,
                top: `${((m.top - staffH * 0.9 - cy0) / ch) * 100}%`,
                height: `${((staffH * 2.8) / ch) * 100}%`,
              }}
            />
          );
        })}
      </div>
    </div>
  );
}

/**
 * 송 맵 탭의 악보 관리 칸: 올리기·고르기·이름·지우기 (악보 그림은 재생 화면이 그린다).
 * children 에는 악보로 하는 일(송 맵 만들기 등)의 버튼을 넣는다.
 */
export function ScorePanel({
  jobId,
  onScore,
  onLibrary,
  children,
}: {
  jobId: string;
  /** 악보를 넣거나 고르거나 지웠을 때 (곡 파일 목록 새로 읽기) */
  onLibrary?: () => void;
  /** 불러온 악보를 바깥(송 맵 만들기)에서도 쓰게 알려준다 */
  onScore?: (s: ScoreData | null) => void;
  children?: React.ReactNode;
}) {
  const { canEdit } = useMe();
  const [score, setScore] = useState<ScoreData | null | undefined>(undefined);
  const [list, setList] = useState<ScoreList>({ active: null, items: [] });
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  const file = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    let alive = true;
    setScore(undefined);
    setMsg("");
    api
      .score(jobId)
      .then((s) => alive && setScore(s))
      .catch(() => alive && setScore(null));
    api.scores(jobId).then((l) => alive && setList(l)).catch(() => {});
    return () => {
      alive = false;
    };
  }, [jobId]);
  const reloadList = () => api.scores(jobId).then(setList).catch(() => {});
  // 고르기·이름·지우기 결과 반영
  const applyLib = (r: { scores: ScoreList; score: ScoreData | null }) => {
    setList(r.scores);
    setScore(r.score);
    onLibrary?.();
  };
  async function pick(sid: string) {
    setBusy(true);
    try {
      applyLib(await api.activateScore(jobId, sid));
      setMsg("");
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function renameCur() {
    const cur = list.items.find((x) => x.active);
    if (!cur) return;
    const name = await ask({ title: "악보 이름", value: cur.name, okText: "바꾸기" });
    if (!name?.trim()) return;
    try {
      applyLib(await api.renameScore(jobId, cur.id, name.trim()));
    } catch (e) {
      setMsg((e as Error).message);
    }
  }
  useEffect(() => onScore?.(score ?? null), [score, onScore]);

  async function upload(f: File) {
    setBusy(true);
    setMsg("악보를 읽는 중…");
    try {
      // 목록에 새로 넣는다 — 이름은 파일 이름 (확장자 빼고)
      const s = await api.uploadScore(jobId, f, f.name.replace(/\.pdf$/i, ""));
      setScore(s);
      void reloadList();
      onLibrary?.();
      setMsg(`${s.pages.length}쪽 · ${s.measures.length}마디${s.tempo ? ` · ♩=${s.tempo}` : ""}`);
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
      if (file.current) file.current.value = "";
    }
  }

  async function remove() {
    const cur = list.items.find((x) => x.active);
    const rest = list.items.length - 1;
    if (
      !(await confirmBox({
        title: "악보 지우기",
        message: `'${cur?.name ?? "악보"}' 를 이 곡에서 지웁니다.` + (rest > 0 ? ` 남은 악보 ${rest}개 중 가장 최근 것을 고릅니다.` : ""),
        okText: "지우기",
        danger: true,
      }))
    )
      return;
    try {
      if (cur) applyLib(await api.deleteScoreItem(jobId, cur.id));
      else {
        await api.deleteScore(jobId);
        setScore(null);
        onLibrary?.();
      }
      setMsg("");
    } catch (e) {
      setMsg((e as Error).message);
    }
  }

  if (score === undefined) return null;
  return (
    <div className="panel">
      <div className="actions" style={{ marginTop: 0, marginBottom: score ? 10 : 0 }}>
        <h2 style={{ margin: 0 }}>
          악보{" "}
          {score && (
            <span className="meta">
              {score.pages.length}쪽 · {score.measures.length}마디{score.tempo ? ` · ♩=${score.tempo}` : ""}
              {score.order ? " · 반복 순서 적용" : ""}
            </span>
          )}
        </h2>
        {list.items.length > 1 && (
          <select
            className="score-pick"
            value={list.active ?? ""}
            disabled={busy || !canEdit}
            onChange={(e) => void pick(e.target.value)}
            title="이 곡에 올린 악보 중 고르기"
          >
            {list.items.map((it) => (
              <option key={it.id} value={it.id}>
                {it.name} ({it.measures}마디)
              </option>
            ))}
          </select>
        )}
        {list.items.length === 1 && <span className="meta">{list.items[0].name}</span>}
        <span style={{ flex: 1 }} />
        {score && children}
        <input
          ref={file}
          type="file"
          accept="application/pdf,.pdf"
          style={{ display: "none" }}
          onChange={(e) => e.target.files?.[0] && void upload(e.target.files[0])}
        />
        {canEdit && (
          <button className="ghost" disabled={busy} onClick={() => file.current?.click()} title="악보 PDF 를 이 곡의 악보 목록에 넣고 고릅니다">
            {score ? "악보 추가" : "악보 PDF 올리기"}
          </button>
        )}
        {score && canEdit && list.items.length > 0 && (
          <button className="ghost" onClick={() => void renameCur()}>
            이름
          </button>
        )}
        {score && canEdit && (
          <button className="ghost" onClick={remove}>
            지우기
          </button>
        )}
      </div>
      {msg && <div className="meta" style={{ marginBottom: 8 }}>{msg}</div>}
      {score?.warnings?.map((w) => (
        <div key={w} className="err" style={{ marginBottom: 6 }}>
          {w}
        </div>
      ))}
      {score && score.measures.length === 0 && (
        <div className="empty">마디를 찾지 못했습니다. 악보 프로그램에서 내보낸 PDF 인지 확인해 주세요 (스캔본은 안 됩니다).</div>
      )}
    </div>
  );
}

/**
 * 쪽 보기에서 옆으로 밀어 쪽 넘기기 (구간 고르기가 꺼져 있을 때). 위아래 스크롤은 브라우저에 맡긴다
 * (touch-action: pan-y). 밀었으면 그 뒤의 '누름'(마디로 이동)은 무시한다.
 */
export function useSwipePages(onPrev: () => void, onNext: () => void) {
  const st = useRef<{ x: number; y: number; id: number } | null>(null);
  const swiped = useRef(false);
  return {
    swiped,
    props: {
      onPointerDown: (e: React.PointerEvent) => {
        swiped.current = false;
        st.current = { x: e.clientX, y: e.clientY, id: e.pointerId };
      },
      onPointerUp: (e: React.PointerEvent) => {
        const s = st.current;
        st.current = null;
        if (!s || s.id !== e.pointerId) return;
        const dx = e.clientX - s.x;
        const dy = e.clientY - s.y;
        if (Math.abs(dx) > 60 && Math.abs(dx) > 1.5 * Math.abs(dy)) {
          swiped.current = true;
          if (dx < 0) onNext();
          else onPrev();
        }
      },
      onPointerCancel: () => {
        st.current = null;
      },
    },
  };
}

/** 마디(data-bar) 위를 끌어 범위를 고르는 포인터 처리. 끌지 않고 떼면 그 마디 하나를 누른 것. */
export function useBarDrag(onSelect: (a: number, b: number) => void, onClick: (bar: number) => void) {
  const [sel, setSel] = useState<{ a: number; b: number } | null>(null);
  const st = useRef<{ a: number; b: number; id: number } | null>(null);
  const barAt = (x: number, y: number) => {
    const el = document.elementFromPoint(x, y)?.closest("[data-bar]") as HTMLElement | null;
    const v = el ? Number(el.dataset.bar) : NaN;
    return Number.isFinite(v) ? v : null;
  };
  return {
    sel,
    props: {
      onPointerDown: (e: React.PointerEvent) => {
        const b = barAt(e.clientX, e.clientY);
        if (b == null || e.button > 0) return;
        e.preventDefault();
        try {
          (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
        } catch {
          /* 이미 끝난 포인터 — 붙잡지 못해도 고르기는 된다 */
        }
        st.current = { a: b, b, id: e.pointerId };
        setSel({ a: b, b });
      },
      onPointerMove: (e: React.PointerEvent) => {
        const s = st.current;
        if (!s || s.id !== e.pointerId) return;
        const b = barAt(e.clientX, e.clientY);
        if (b != null && b !== s.b) {
          s.b = b;
          setSel({ a: s.a, b });
        }
      },
      onPointerUp: (e: React.PointerEvent) => {
        const s = st.current;
        if (!s || s.id !== e.pointerId) return;
        st.current = null;
        setSel(null);
        if (s.a === s.b) onClick(s.a);
        else onSelect(Math.min(s.a, s.b), Math.max(s.a, s.b));
      },
      onPointerCancel: () => {
        st.current = null;
        setSel(null);
      },
    },
  };
}

/**
 * 재생 창의 악보: 한 쪽 전체를 화면 높이에 맞춰 보여준다. 연주 위치의 쪽을 따라가고(쪽의 마지막
 * 마디에서 미리 넘긴다), ‹ › 로 넘길 수도 있다. 마디를 누르면 그 마디로 이동, 여러 마디를 끌면
 * 그 범위를 반복한다. 반복 중인 마디는 칠해 둔다.
 */
// 고친 마디 덮개 크기 — lib/drawNotation 의 PATCH_* 와 같아야 한다 (그 모듈은 그릴 때만 받는다)
export const PATCH_ABOVE = 1.5;
export const PATCH_SPAN = 1.5 + 1 + 0.9;

interface Strip {
  y0: number;
  y1: number;
  /** 이 조각의 줄 (null = 쪽 전체 — 자르지 않음, -1 = 첫 줄 위 제목) */
  system: number | null;
  /** 이 줄 위에 벌릴 높이 */
  gap: number;
  clip?: string;
}

const seamCache = new Map<string, Seam[]>();

/** 고친 마디 하나: 원본 그림 위에 흰 칸을 덮고 고친 음표를 그린다 (VexFlow 는 그릴 때만 받는다) */
/**
 * 덮개에 같이 그릴 것: 줄 첫 마디면 음자리표, 곡 첫 마디거나 박자가 바뀌면 박자표, 반복 시작·끝이면 도돌이표.
 * 덮개가 원본의 마디를 통째로 가리므로 원본에 있던 이것들을 다시 그려야 한다.
 */
export function patchDeco(score: ScoreData, mi: number, notation: Notation, bar: number): PatchDecoT {
  const ms = score.measures[mi];
  const prev = mi > 0 ? score.measures[mi - 1] : null;
  const m = notation.measures[bar - 1];
  const pm = bar > 1 ? notation.measures[bar - 2] : null;
  return {
    clef: !prev || prev.page !== ms.page || prev.system !== ms.system,
    time: bar === 1 || (!!m && !!pm && (m.beats !== pm.beats || m.unit !== pm.unit)),
    repeatStart: !!score.repeats?.starts.includes(mi + 1),
    repeatEnd: !!score.repeats?.ends.includes(mi + 1),
  };
}
type PatchDecoT = { clef?: boolean; time?: boolean; repeatStart?: boolean; repeatEnd?: boolean };

export function MeasurePatch({ m, aspect, deco }: { m: NMeasure; aspect: number; deco?: PatchDecoT }) {
  const el = useRef<HTMLDivElement | null>(null);
  const decoKey = JSON.stringify(deco ?? {});
  useEffect(() => {
    let alive = true;
    import("../lib/drawNotation").then(({ drawMeasurePatch }) => {
      if (!alive || !el.current) return;
      try {
        drawMeasurePatch(el.current, m, aspect, deco);
      } catch {
        /* 못 그리면 원본 그대로 보인다 */
      }
    });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [m, aspect, decoKey]);
  return <div ref={el} className="nt-patch-svg" />;
}

/** 원본 악보의 마디 하나를 잘라 크게 (편집 창의 '원본') */
export function scoreCropRect(score: ScoreData, mi: number) {
  const m = score.measures[mi];
  const pg = score.pages[m.page];
  const sh = m.bot - m.top;
  const pad = sh * 0.5;
  const x0 = Math.max(0, m.x0 - pad);
  const x1 = Math.min(pg.w, m.x1 + pad);
  const y0 = Math.max(0, Math.min(m.y0, m.top - sh * 1.4));
  const y1 = Math.min(pg.h, Math.max(m.y1, m.bot + sh * 1.2));
  return { m, pg, x0, x1, y0, y1, aspect: (x1 - x0) / (y1 - y0) };
}

export function ScoreCrop({ score, mi, maxH }: { score: ScoreData; mi: number; maxH: string }) {
  const { m, pg, x0, x1, y0, y1, aspect } = scoreCropRect(score, mi);
  return (
    <div className="ink-zoom-box" style={{ width: `min(100%, calc(${maxH} * ${aspect}))`, aspectRatio: `${aspect}` }}>
      <img
        src={api.fileUrl(score.page_urls[m.page])}
        alt=""
        draggable={false}
        style={{
          width: `${(pg.w / (x1 - x0)) * 100}%`,
          height: `${(pg.h / (y1 - y0)) * 100}%`,
          left: `${(-x0 / (x1 - x0)) * 100}%`,
          top: `${(-y0 / (y1 - y0)) * 100}%`,
        }}
      />
    </div>
  );
}

export function ScoreSheet({
  chords,
  selected,
  score,
  bar,
  loop,
  onPickBar,
  onSelect,
  jobId,
  notation,
}: {
  /** 필기를 저장할 곡 (없으면 필기 없음) */
  jobId?: string;
  /** 마디 위에 얹을 코드 */
  chords?: ChordMap | null;
  /** 코드를 고치려고 고른 마디 */
  selected?: number | null;
  /** 송 맵에서 고친 마디(edited)는 원본 위에 덮어 그린다 */
  notation?: Notation | null;
  score: ScoreData;
  bar: number;
  /** 반복 중인 음원 마디 범위 */
  loop: { from: number; to: number } | null;
  onPickBar: (bar: number) => void;
  /** 구간 반복이 켜져 있을 때만 — 없으면 마디를 누르면 이동, 옆으로 밀면 쪽 넘기기 */
  onSelect?: (from: number, to: number) => void;
}) {
  const k = measureOfBar(score, Math.max(1, bar)) ?? 0;
  const m = score.measures[k];
  let page = m?.page ?? 0;
  const nextK = measureOfBar(score, Math.max(1, bar) + 1);
  if (m && nextK != null && score.measures[nextK].page !== page) page = score.measures[nextK].page;

  const firstBarOf = useMemo(() => {
    const out = new Map<number, number>();
    const n = score.order ? score.order.length : score.measures.length;
    for (let b = 1; b <= n; b++) {
      const kk = measureOfBar(score, b);
      if (kk != null && !out.has(kk)) out.set(kk, b);
    }
    return out;
  }, [score]);
  // 반복 범위에 드는 악보 마디들
  const inLoop = useMemo(() => {
    const s = new Set<number>();
    if (loop) for (let b = loop.from; b <= loop.to; b++) {
      const kk = measureOfBar(score, b);
      if (kk != null) s.add(kk);
    }
    return s;
  }, [score, loop]);

  const [view, setView] = useState(page);
  const followed = useRef(page);
  useEffect(() => {
    if (followed.current === page) return;
    followed.current = page;
    setView(page);
  }, [page]);
  const pages = score.pages.length;
  const pv = Math.max(0, Math.min(pages - 1, view));
  const pg = score.pages[pv];

  const drag = useBarDrag(onSelect ?? (() => {}), onPickBar);
  const swipe = useSwipePages(() => setView((v) => Math.max(0, v - 1)), () => setView((v) => Math.min(pages - 1, v + 1)));
  const dragSet = useMemo(() => {
    const s = new Set<number>();
    if (drag.sel) for (let b = Math.min(drag.sel.a, drag.sel.b); b <= Math.max(drag.sel.a, drag.sel.b); b++) {
      const kk = measureOfBar(score, b);
      if (kk != null) s.add(kk);
    }
    return s;
  }, [score, drag.sel]);

  // 펜 필기
  const ink = useScoreInk(jobId ?? "");
  const [inking, setInking] = useState(false);
  // 필기 중에 마디를 누르면 그 마디를 크게 띄워 쓴다
  const [zoom, setZoom] = useState<number | null>(null);
  const [tool, setTool] = useState<InkTool>({ kind: "pen", color: INK_COLORS[0].c });

  // 코드를 보일 때: 쪽을 줄마다 잘라 사이를 벌리고, 벌린 자리(오선 위)에 코드를 적는다
  const imgUrl = api.fileUrl(score.page_urls[pv]);
  const img = useImage(chords ? imgUrl : null);
  const rows = useMemo(() => {
    const bySys = new Map<number, ScoreMeasure>();
    for (const x of score.measures) if (x.page === pv && !bySys.has(x.system)) bySys.set(x.system, x);
    return [...bySys.values()].sort((a, b) => a.top - b.top);
  }, [score, pv]);
  /** 코드 글자가 들어갈 높이 (오선 높이만큼) */
  const chordH = rows.length ? Math.max(...rows.map((r) => r.bot - r.top)) : 0;
  const strips = useMemo<Strip[]>(() => {
    if (!chords || !rows.length) return [{ y0: 0, y1: pg.h, system: null, gap: 0 }];
    let seams = seamCache.get(imgUrl);
    // 쪽을 넘긴 직후엔 앞 쪽 그림을 아직 들고 있을 수 있다
    if (!seams && img && img.src === new URL(imgUrl, location.href).href) {
      seams = findSeams(img, pg, rows);
      seamCache.set(imgUrl, seams);
    }
    const c = seams ?? straightSeams(pg, rows);
    return [
      { y0: 0, y1: c[0].min, system: -1, gap: 0, clip: clipBetween(null, c[0], pg) },
      ...rows.map((r, i) => ({
        y0: c[i].min,
        y1: c[i + 1]?.min ?? pg.h,
        system: r.system,
        // 윗줄 것이 선 아래로 내려온 만큼 더 벌린다
        gap: chordH + c[i].max - c[i].min,
        clip: clipBetween(c[i], c[i + 1] ?? null, pg),
      })),
    ];
  }, [!!chords, rows, img, imgUrl, pg, chordH]); // eslint-disable-line react-hooks/exhaustive-deps
  const fullH = pg.h + strips.reduce((n, x) => n + x.gap, 0);

  return (
    <div className={`sheet${onSelect ? " selecting" : ""}`} style={{ maxWidth: `calc((100vh - 70px) * ${pg.w / fullH})` }}>
      {jobId && (
        <div className="actions ink-bar">
          <span style={{ flex: 1 }} />
          {inking ? (
            <>
              {INK_COLORS.map((c) => (
                <button key={c.c} className={`ghost ink-color${tool.kind === "pen" && tool.color === c.c ? " on" : ""}`}
                  onClick={() => setTool({ kind: "pen", color: c.c })} title={c.label} aria-label={c.label}>
                  <span style={{ background: c.c }} />
                </button>
              ))}
              <button className={`ghost${tool.kind === "eraser" ? " on" : ""}`} onClick={() => setTool({ kind: "eraser" })}>지우개</button>
              <button className="ghost" onClick={ink.back} disabled={!ink.canUndo}>↶</button>
              <span className="meta">{ink.state === "saving" ? "저장 중…" : ink.state === "saved" ? "저장됨" : ink.state === "error" ? "저장 실패" : "마디를 누르면 크게 열어 씁니다"}</span>
              <button onClick={() => setInking(false)}>필기 끝</button>
            </>
          ) : (
            <button className="ghost" onClick={() => setInking(true)} title="원본 악보 위에 펜으로 쓰기 (자동 저장)">✏ 필기</button>
          )}
        </div>
      )}
      <div className="score-page sheet-page" style={{ aspectRatio: `${pg.w} / ${fullH}` }} {...(onSelect && !inking ? drag.props : swipe.props)}>
        {strips.map((st, si) => (
          <Fragment key={si}>
            {st.gap > 0 && (
              <div className="chord-gap" style={{ height: `${(st.gap / fullH) * 100}%` }}>
                {score.measures.map((ms, mi) =>
                  ms.page !== pv || ms.system !== st.system ? null : (
                    <ChordLabel
                      key={mi}
                      names={chords?.[firstBarOf.get(mi) ?? -1]}
                      style={{
                        left: `${(ms.x0 / pg.w) * 100}%`,
                        width: `${((ms.x1 - ms.x0) / pg.w) * 100}%`,
                        bottom: 0,
                        height: `${(chordH / st.gap) * 100}%`,
                        fontSize: `max(9px, ${((chordH * 0.62) / pg.w) * 100}cqw)`,
                      }}
                    />
                  ),
                )}
              </div>
            )}
            <div className="sheet-strip" style={{ height: `${((st.y1 - st.y0) / fullH) * 100}%` }}>
              <div
                className="sheet-layer"
                style={{ height: `${(pg.h / (st.y1 - st.y0)) * 100}%`, top: `${(-st.y0 / (st.y1 - st.y0)) * 100}%` }}
              >
                  <img src={imgUrl} alt={`${pv + 1}쪽`} draggable={false} style={{ clipPath: st.clip }} />
                  {notation &&
                    score.measures.map((ms, mi) => {
                      const b = firstBarOf.get(mi);
                      const nm = b != null ? notation.measures[b - 1] : undefined;
                      if (ms.page !== pv || (st.system != null && ms.system !== st.system) || !nm?.edited) return null;
                      const h = ms.bot - ms.top;
                      const x0 = ms.x0 + h * 0.06;
                      const w = ms.x1 - ms.x0 - h * 0.12;
                      const top = ms.top - h * PATCH_ABOVE;
                      return (
                        <div
                          key={`p${mi}`}
                          className="nt-patch"
                          title={`${b}마디 — 송 맵에서 고침`}
                          style={{
                            left: `${(x0 / pg.w) * 100}%`,
                            width: `${(w / pg.w) * 100}%`,
                            top: `${(top / pg.h) * 100}%`,
                            height: `${((h * PATCH_SPAN) / pg.h) * 100}%`,
                          }}
                        >
                          <MeasurePatch m={nm} aspect={w / (h * PATCH_SPAN)} deco={patchDeco(score, mi, notation, b!)} />
                        </div>
                      );
                    })}
                  {score.measures.map((ms, mi) =>
                    ms.page !== pv || (st.system != null && ms.system !== st.system) || !firstBarOf.has(mi) ? null : (
                      <div
                        key={mi}
                        data-bar={firstBarOf.get(mi)}
                        className={`score-bar${mi === k ? " on" : ""}${inLoop.has(mi) ? " inloop" : ""}${selected === firstBarOf.get(mi) ? " editing" : ""}${dragSet.has(mi) ? " picking" : ""}`}
                        title={`${firstBarOf.get(mi)}마디 — 누르면 이동${onSelect ? ", 끌면 구간 반복" : ""}`}
                        onClick={
                          inking
                            ? () => !swipe.swiped.current && setZoom(mi)
                            : onSelect
                              ? undefined
                              : () => !swipe.swiped.current && onPickBar(firstBarOf.get(mi)!)
                        }
                        style={{
                          left: `${(ms.x0 / pg.w) * 100}%`,
                          width: `${((ms.x1 - ms.x0) / pg.w) * 100}%`,
                          top: `${((ms.top - (ms.bot - ms.top) * 0.9) / pg.h) * 100}%`,
                          height: `${(((ms.bot - ms.top) * 2.8) / pg.h) * 100}%`,
                        }}
                      />
                    ),
                  )}
              </div>
              {jobId && (
                <div className="sheet-ink">
                <InkLayer
                  key={pv}
                  strokes={ink.doc.pages[String(pv)] ?? []}
                  editing={false}
                  tool={tool}
                  onChange={(f) => ink.change(pv, f)}
                  view={{ x: 0, y: st.y0 / pg.h, w: 1, h: (st.y1 - st.y0) / pg.h }}
                />
                </div>
              )}
            </div>
          </Fragment>
        ))}
      </div>
      {jobId && zoom != null && score.measures[zoom] && (
        <InkZoom
          imgUrl={(p) => api.fileUrl(score.page_urls[p])}
          pageW={(p) => score.pages[p].w}
          pageH={(p) => score.pages[p].h}
          measures={score.measures}
          start={zoom}
          strokesOf={(p) => ink.doc.pages[String(p)] ?? []}
          onChange={ink.change}
          tool={tool}
          setTool={setTool}
          back={ink.back}
          canUndo={ink.canUndo}
          state={ink.state}
          onClose={() => setZoom(null)}
        />
      )}
      {pages > 1 && (
        <div className="score-nav">
          <button className="ghost" onClick={() => setView(pv - 1)} disabled={pv <= 0} aria-label="이전 쪽">‹</button>
          <span className="meta">{pv + 1} / {pages}</span>
          <button className="ghost" onClick={() => setView(pv + 1)} disabled={pv >= pages - 1} aria-label="다음 쪽">›</button>
        </div>
      )}
    </div>
  );
}
