import { useEffect, useRef, useState } from "react";
import { api } from "../api";
import { ask, confirmBox } from "../lib/dialog";
import { useMe } from "../lib/me";
import type { ChordDoc, Job } from "../types";

/** 마디 번호 → 코드 1개(마디 전체) 또는 2개(앞 반, 뒤 반. ""=없음) */
export type ChordMap = ChordDoc["bars"];

const SHOW_KEY = "chords.show";
const readShow = () => {
  try {
    return localStorage.getItem(SHOW_KEY) !== "0";
  } catch {
    return true;
  }
};

/** 곡의 코드를 받아 두고, 찾는 중이면 끝날 때까지 지켜본다. 송 맵이 바뀌면 마디 배치가 달라져 다시 받는다. */
export function useChords(job: Job | null) {
  const [doc, setDoc] = useState<ChordDoc | null>(null);
  const [err, setErr] = useState("");
  const [show, setShowState] = useState(readShow);
  const [editing, setEditing] = useState(false);
  const id = job?.id ?? null;
  const now = useRef(id);
  now.current = id;
  const mapSig = JSON.stringify(job?.songmap ?? null);

  useEffect(() => {
    setDoc(null);
    setErr("");
    setEditing(false);
  }, [id]);
  useEffect(() => {
    let alive = true;
    if (id) api.chords(id).then((d) => alive && setDoc(d)).catch(() => {});
    return () => {
      alive = false;
    };
  }, [id, mapSig]);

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

  const run = async (f: (id: string) => Promise<ChordDoc>) => {
    if (!id) return;
    setErr("");
    try {
      const d = await f(id);
      if (now.current === id) setDoc(d); // 기다리는 사이 다른 곡으로 옮겼으면 버린다
    } catch (e) {
      if (now.current === id) setErr((e as Error).message);
    }
  };
  const detect = () => run(api.detectChords);
  const edit = async (bar: number) => {
    const v = await ask({
      title: `${bar}마디 코드`,
      message: "하나면 마디 전체, 두 개면 띄어 써서 앞 반 · 뒤 반 (한쪽이 비면 -). 비우면 지웁니다.",
      value: (doc?.bars[bar] ?? []).map((c) => c || "-").join(" "),
      placeholder: "예: Gm7 또는 Gm7 C7",
      okText: "저장",
      allowEmpty: true,
    });
    if (v != null) await run((i) => api.editChords(i, bar, v.trim() ? v.trim().split(/\s+/) : []));
  };
  const setShow = (on: boolean) => {
    setShowState(on);
    if (!on) setEditing(false);
    try {
      localStorage.setItem(SHOW_KEY, on ? "1" : "0");
    } catch {
      /* 저장 못 해도 이번엔 된다 */
    }
  };
  return {
    doc,
    err: err || (doc?.status === "error" ? doc.error ?? "코드를 찾지 못했습니다" : ""),
    running,
    show,
    setShow,
    editing: editing && !!doc?.found && show,
    setEditing,
    detect,
    edit,
    /** 화면에 그릴 코드 (숨겼거나 아직 없으면 null) */
    map: show && doc?.found ? doc.bars : null,
  };
}

/** 코드 찾기 · 보이기 · 고치기 버튼 줄 */
export function ChordControls({ ch }: { ch: ReturnType<typeof useChords> }) {
  const { canEdit } = useMe();
  if (!ch.doc || (!canEdit && !ch.doc.found)) return null;
  const again = async () => {
    if (
      await confirmBox({
        title: "코드를 다시 찾을까요?",
        message: "자동으로 찾은 코드는 새 결과로 바뀝니다. 직접 고친 마디는 그대로 둡니다.",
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
      ) : !ch.doc.found ? (
        <button className="ghost" onClick={() => void ch.detect()} title="베이스와 나머지 악기 트랙에서 마디별 코드를 찾습니다">
          코드 찾기
        </button>
      ) : (
        <>
          <button className={`ghost${ch.show ? " on" : ""}`} aria-pressed={ch.show} onClick={() => ch.setShow(!ch.show)}>
            {ch.show ? "보임" : "숨김"}
          </button>
          {canEdit && ch.show && (
            <button className={`ghost${ch.editing ? " on" : ""}`} aria-pressed={ch.editing} onClick={() => ch.setEditing(!ch.editing)}>
              {ch.editing ? "고치기 끝" : "고치기"}
            </button>
          )}
          {canEdit && ch.show && !ch.editing && (
            <button className="ghost" onClick={() => void again()}>다시 찾기</button>
          )}
          {ch.show && (
            <span className="meta">{ch.editing ? "고칠 마디를 누르세요" : "자동으로 찾은 초안이라 틀린 곳이 있을 수 있습니다"}</span>
          )}
        </>
      )}
      {ch.err && <span className="err">{ch.err}</span>}
    </div>
  );
}

/** 악보 마디에 얹는 코드 — 오선 아래 (앞 반은 왼쪽, 뒤 반은 가운데부터) */
export function ChordLabel({ names }: { names?: string[] }) {
  if (!names?.some(Boolean)) return null;
  return (
    <span className={`chord-label${names.length > 1 ? " two" : ""}`}>
      {names.map((c, i) => (
        <b key={i}>{c}</b>
      ))}
    </span>
  );
}
