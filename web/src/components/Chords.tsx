import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { api } from "../api";
import { applyEdit, chordMap } from "../lib/chords";
import { confirmBox } from "../lib/dialog";
import { useMe } from "../lib/me";
import type { Bar, ChordDoc, Job } from "../types";

const SHOW_KEY = "chords.show";
const readShow = () => {
  try {
    return localStorage.getItem(SHOW_KEY) !== "0";
  } catch {
    return true;
  }
};

export type ChordItem = { s: number; e: number; c: string };

/** 곡의 코드. 찾는 중이면 끝날 때까지 지켜보고, 고치면 화면부터 바꾼 뒤 차례대로 저장한다. */
export function useChords(job: Job | null, bars: Bar[], duration: number) {
  const [doc, setDoc] = useState<ChordDoc | null>(null);
  const [err, setErr] = useState("");
  const [show, setShowState] = useState(readShow);
  const id = job?.id ?? null;
  const now = useRef(id);
  now.current = id;
  // 저장 대기 줄 — 빠르게 여러 번 눌러도 누른 순서대로 저장된다
  const queue = useRef<Promise<void>>(Promise.resolve());
  const waiting = useRef(0);

  useEffect(() => {
    let alive = true;
    setDoc(null);
    setErr("");
    if (id) api.chords(id).then((d) => alive && setDoc(d)).catch(() => {});
    return () => {
      alive = false;
    };
  }, [id]);

  const running = doc?.status === "running";
  useEffect(() => {
    if (!id || !running) return;
    let alive = true;
    const t = window.setInterval(() => {
      api.chords(id).then((d) => alive && setDoc(d)).catch(() => {});
    }, 2000);
    return () => {
      alive = false;
      window.clearInterval(t);
    };
  }, [id, running]);

  const detect = async () => {
    if (!id) return;
    setErr("");
    try {
      const d = await api.detectChords(id);
      if (now.current === id) setDoc(d); // 기다리는 사이 다른 곡으로 옮겼으면 버린다
    } catch (e) {
      if (now.current === id) setErr((e as Error).message);
    }
  };
  const edit = useCallback(
    (items: ChordItem[]) => {
      if (!id || !items.length) return;
      setErr("");
      setDoc((d) => (d ? { ...d, segs: applyEdit(d.segs ?? [], items) } : d));
      waiting.current++;
      queue.current = queue.current.then(async () => {
        let d: ChordDoc | null = null;
        try {
          d = await api.editChords(id, items);
        } catch (e) {
          if (now.current === id) setErr(`저장하지 못했습니다: ${(e as Error).message}`);
          d = await api.chords(id).catch(() => null);
        }
        // 뒤에 더 기다리는 것이 있으면 그 결과로 맞춘다 (먼저 온 응답이 화면을 되돌리지 않게)
        if (--waiting.current === 0 && d && now.current === id) setDoc(d);
      });
    },
    [id],
  );
  const setShow = (on: boolean) => {
    setShowState(on);
    try {
      localStorage.setItem(SHOW_KEY, on ? "1" : "0");
    } catch {
      /* 저장 못 해도 이번엔 된다 */
    }
  };
  const segs = doc?.segs ?? null;
  const all = useMemo(() => (segs ? chordMap(segs, bars, duration) : null), [segs, bars, duration]);
  return {
    loaded: !!doc,
    found: !!segs,
    err: err || (doc?.status === "error" ? doc.error ?? "코드를 찾지 못했습니다" : ""),
    running,
    show,
    setShow,
    detect,
    edit,
    all,
    /** 화면에 그릴 코드 (숨겼거나 아직 없으면 null) */
    map: show ? all : null,
  };
}

/** 코드 찾기 · 보이기 · 고치기 줄. 고치기는 송 맵에서 한다 — 다른 화면에서 누르면 송 맵으로 간다. */
export function ChordControls({
  ch,
  editing,
  onEdit,
  inMap,
}: {
  ch: ReturnType<typeof useChords>;
  editing: boolean;
  /** 고치기 켜고 끄기, 또는 송 맵으로 가기 */
  onEdit?: () => void;
  inMap: boolean;
}) {
  const { canEdit } = useMe();
  if (!ch.loaded || (!canEdit && !ch.found)) return null;
  const again = async () => {
    if (
      await confirmBox({
        title: "코드를 다시 찾을까요?",
        message: "자동으로 찾은 코드는 새 결과로 바뀝니다. 직접 고친 자리는 그대로 둡니다.",
        okText: "다시 찾기",
      })
    )
      void ch.detect();
  };
  return (
    <div className="actions chord-bar">
      <span className="meta">코드</span>
      {ch.running ? (
        <span className="meta">코드 찾는 중…</span>
      ) : (
        <>
          {ch.found ? (
            <button className={`ghost${ch.show ? " on" : ""}`} aria-pressed={ch.show} onClick={() => ch.setShow(!ch.show)}>
              {ch.show ? "보임" : "숨김"}
            </button>
          ) : (
            <button className="ghost" onClick={() => void ch.detect()} title="베이스와 나머지 악기 트랙에서 마디별 코드를 찾습니다">
              코드 찾기
            </button>
          )}
          {canEdit && onEdit && (inMap || ch.found) && (
            <button className={`ghost${editing ? " on" : ""}`} aria-pressed={editing} onClick={onEdit}>
              {editing ? "고치기 끝" : inMap ? "코드 고치기" : "송 맵에서 고치기"}
            </button>
          )}
          {canEdit && inMap && ch.found && !editing && (
            <button className="ghost" onClick={() => void again()}>다시 찾기</button>
          )}
          {editing && <span className="meta">고칠 마디를 누르세요. 바꾸면 바로 저장됩니다</span>}
        </>
      )}
      {ch.err && <span className="err">{ch.err}</span>}
    </div>
  );
}

/** 오선 위의 코드 (앞 반은 왼쪽, 뒤 반은 가운데부터). 자리와 글자 크기는 style 로 */
export function ChordLabel({ names, style }: { names?: string[]; style: CSSProperties }) {
  if (!names?.some(Boolean)) return null;
  return (
    <span className="chord-label" style={style}>
      {names.map((c, i) => (
        <b key={i}>{c}</b>
      ))}
    </span>
  );
}
