import { readClickOffset } from "../hooks/useLiveMetronome";
import { createPortal } from "react-dom";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ask, choose, confirmBox } from "../lib/dialog";
import { api } from "../api";
import { useAudioEngine } from "../hooks/useAudioEngine";
import { barAtTime, barsFromMap, emptyRange, nearestBar, stepOf } from "../lib/songmap";
import { ownsVersion, useMe } from "../lib/me";
import { stemFilesOf } from "../lib/stems";
import { showTime } from "../lib/time";
import type { Job, MapPayload, MapRange, MapVersion, ScoreData, SongMap } from "../types";
import { PlayView, usePlayLoop } from "./PlayView";
import { ScorePanel } from "./ScoreView";
import { ScorePdfButton } from "./ScorePdfButton";
import { PickedSong, SongPicker } from "./SongPicker";
import { NotationEditor } from "./NotationEditor";
import { TimeInput } from "./TimeInput";
import { Waveform, type LoopRegion, type WaveMode } from "./Waveform";

const STEM_LABEL: Record<string, string> = {
  drums: "드럼",
  bass: "베이스",
  vocals: "보컬",
  other: "기타",
  original: "원본",
  click: "메트로놈",
};

interface Props {
  jobs: Job[];
  onChanged: () => void;
  /** 보관함에서 고른 곡 */
  pick?: { id: string; n: number; chords?: boolean } | null;
  /** '코드 고치기' 로 열고 들어온 것을 처리했음 (탭을 오갈 때마다 다시 켜지지 않게) */
  onChordsOpened?: () => void;
}

export function SongMapTab({ jobs, onChanged, pick, onChordsOpened }: Props) {
  const me = useMe();
  const { canEdit } = me;
  const done = useMemo(() => jobs.filter((j) => j.status === "done"), [jobs]);
  const [jobId, setJobId] = useState(pick?.id ?? "");
  // 코드 고치기 판이 열려 있나
  const [editChords, setEditChords] = useState(false);
  // 보관함에서 곡을 누르면 그 곡으로 (같은 곡을 다시 눌러도 n 이 올라가 다시 반영된다)
  useEffect(() => {
    if (pick) setJobId(pick.id);
    if (pick?.chords) {
      setEditChords(true);
      onChordsOpened?.();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pick]);
  const job = useMemo(() => done.find((j) => j.id === jobId) ?? null, [done, jobId]);
  // 지금 보고 있는 곡. 응답이 늦게 온 이전 곡의 구성표가 새 곡 화면에 덮이지 않게 한다
  // — 그 상태로 저장하면 다른 곡의 구성표가 이 곡에 저장된다 (Summer time → 라시사 에서 실제로 있었다).
  const jobIdRef = useRef(jobId);
  jobIdRef.current = jobId;

  const [map, setMap] = useState<SongMap | null>(null);
  const [payload, setPayload] = useState<MapPayload | null>(null);
  // 다른 기기에서 송 맵이 바뀌었는데 이 화면에 저장 안 한 편집이 있어 자동으로 못 불러온 상태
  const [stale, setStale] = useState(false);
  const [peaks, setPeaks] = useState<number[] | null>(null);
  // 파형에 어떤 트랙을 그릴지. 드럼이 타점이 뚜렷해 마디 잡기엔 제일 좋지만,
  // 드럼이 늦게 들어오는 곡은 앞부분이 비어 보여서 원본으로 바꿀 수 있어야 한다.
  const [stem, setStem] = useState("drums");
  const [mode, setMode] = useState<WaveMode>("seek");
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  const [addBar, setAddBar] = useState("");
  const [bulk, setBulk] = useState("");

  // 파형에 그릴 수 있는 트랙. 제외 믹스(no_*)와 버전별 메트로놈은 뺀다.
  const stems = useMemo(() => {
    const found = job ? stemFilesOf(job) : new Map<string, unknown>();
    const order = ["drums", "bass", "other", "vocals", "original", "click"];
    return order.filter((k) => found.has(k));
  }, [job]);

  const engine = useAudioEngine(job);
  const duration = payload?.duration || job?.duration || engine.duration || 0;

  // 편집 중인 구성표에서 즉시 마디를 계산한다 (저장 전에도 파형에 반영)
  const bars = useMemo(() => barsFromMap(map, duration), [map, duration]);
  const playLoop = usePlayLoop(engine, bars, duration, job?.id ?? null);
  const { mixer, region: loop, setRegion: setLoopRegion } = playLoop;

  /**
   * fromBar~toBar 구간을 연습할 반복 범위: 2마디 전부터 다음 구간 첫 마디 끝까지
   * (Verse A 13~18 → 11~19마디). 들어가는 흐름과 넘어가는 첫 마디까지 연습하려고.
   */
  const loopFor = (fromBar: number, toBar: number) => {
    if (!bars.length) return null;
    const first = bars[0].bar;
    const last = bars[bars.length - 1].bar;
    const a = Math.max(first, fromBar - 2);
    const b = Math.min(last, toBar + 1);
    const start = bars.find((x) => x.bar === a)?.start;
    const end = bars.find((x) => x.bar === b + 1)?.start ?? duration;
    if (start == null || end - start < 0.3) return null;
    return { start, end, fromBar: a, toBar: b };
  };
  const sameLoop = (x: LoopRegion | null, y: LoopRegion | null) =>
    !!x && !!y && Math.abs(x.start - y.start) < 0.002 && Math.abs(x.end - y.end) < 0.002;

  const load = useCallback(async (id: string) => {
    const d = await api.map(id);
    if (id !== jobIdRef.current) return;
    setPayload(d);
    setStale(false);
    setMap(
      d.map?.ranges?.length
        ? d.map
        : { anchor: 0, bpm: d.bpm ?? 120, ranges: [emptyRange(1)] },
    );
  }, []);

  useEffect(() => {
    setPayload(null);
    setMap(null);
    if (!jobId) return;
    load(jobId).catch((e) => setMsg(e.message));
  }, [jobId, load]);

  // 곡이 바뀌면 그 곡에 있는 스템으로 맞춘다
  useEffect(() => {
    if (stems.length && !stems.includes(stem)) setStem(stems[0]);
  }, [stems, stem]);

  // 파형 피크 — 서버가 캐시하므로 같은 조합은 즉시 온다
  useEffect(() => {
    setPeaks(null);
    if (!jobId || !stem) return;
    let alive = true;
    api
      .peaks(jobId, stem, 12000)
      .then((d) => alive && setPeaks(d.peaks))
      .catch(() => alive && setPeaks(null));
    return () => {
      alive = false;
    };
  }, [jobId, stem]);

  const versions: MapVersion[] = payload?.versions ?? [];
  const active = payload?.active ?? null;
  const activeVer = versions.find((v) => v.id === active) ?? null;
  // 잠긴 버전이 활성이면 덮어쓰지 못한다 — 저장은 '새 버전으로 저장' 이 된다
  const locked = !!activeVer?.locked;
  const mine = ownsVersion(me, activeVer?.owner);

  /**
   * 다른 기기(또는 다른 탭)에서 이 곡의 송 맵·버전·잠금이 바뀌면 다시 불러온다.
   * 목록은 8초마다(앱으로 돌아오면 바로) 갱신되는데 송 맵 화면은 곡을 고를 때 한 번만 받아서,
   * 예전엔 새로고침 전까지 다른 곳의 변경(잠금 등)이 안 보였다. 저장 안 한 편집이 있으면
   * 덮어쓰지 않고 띠로 알린다.
   */
  const sigOf = (activeId: string | null | undefined, vers: MapVersion[] | undefined, m: unknown) =>
    JSON.stringify([
      activeId ?? null,
      (vers ?? []).map((v) => [v.id, v.name, !!v.locked, !!v.has_pin, v.updated ?? null]),
      m ?? null,
    ]);
  const serverSig = job ? sigOf(job.map_active, job.map_versions, job.songmap) : "";
  const loadedSig = payload ? sigOf(payload.active, payload.versions, payload.map) : "";
  const dirty = !!payload && !!map && JSON.stringify(map) !== JSON.stringify(payload.map);
  useEffect(() => {
    if (!job || !payload || !serverSig || serverSig === loadedSig) return;
    if (dirty) setStale(true);
    else void load(job.id).then(() => setMsg("다른 기기에서 바뀐 송 맵을 불러왔습니다."));
    // serverSig 가 바뀔 때만 (내 저장 직후 목록이 아직 옛것이어도 다시 불러오지 않게)
  }, [serverSig]);

  /** 잠그기: PIN 은 선택. 비우면 만든 사람만 풀 수 있다 */
  const lockActive = async () => {
    if (!job || !active) return;
    const pin = await ask({
      title: "🔒 이 버전 잠그기",
      message: "덮어쓰기·이름 변경·삭제·재검출이 막힙니다. 풀 때 쓸 PIN(4~12자)을 정하세요. 비워 두면 PIN 없이, 만든 사람만 풀 수 있습니다.",
      kind: "pin",
      placeholder: "PIN (선택)",
      okText: "잠그기",
      allowEmpty: true,
    });
    if (pin === null) return;
    if (pin.trim() && !/^.{4,12}$/.test(pin.trim())) {
      setMsg("PIN 은 4~12자여야 합니다.");
      return;
    }
    // 이 기기의 클릭 보정도 같이 저장한다 — 잠긴 동안 모든 기기가 이 값으로 클릭을 내서, 잠근
    // 기기에서 맞춘 대로 들린다
    await verAction(
      () => api.lockVersion(job.id, active, { locked: true, pin: pin.trim(), click_offset_ms: readClickOffset() }),
      "이 버전을 잠갔습니다. 덮어쓰기·삭제가 막히고, 클릭은 이 기기에서 맞춘 대로 모든 기기에서 납니다.",
    );
  };
  const unlockActive = async () => {
    if (!job || !active || !activeVer) return;
    let pin = "";
    if (activeVer.has_pin) {
      const v = await ask({ title: "🔓 잠금 풀기", message: `'${activeVer.name}' 버전의 PIN 을 입력하세요.`, kind: "pin", okText: "풀기" });
      if (v === null) return;
      pin = v.trim();
    } else if (
      !(await confirmBox({ title: "🔓 잠금 풀기", message: "잠금을 풀면 이후 저장할 때 이 버전이 덮어써집니다.", okText: "풀기" }))
    )
      return;
    await verAction(() => api.lockVersion(job.id, active, { locked: false, pin }), "잠금을 풀었습니다.");
  };

  // ---------------- 파형 조작 ----------------
  /** 클릭한 자리를 그 마디의 첫박으로 고정한다. 녹음물은 박자가 미세하게 움직인다. */
  const tapDownbeat = (t: number) => {
    if (!map) return;
    const near = nearestBar(bars, t);
    const barNo = near ? near.bar : 1;
    setMap(pinBar(map, barNo, t));
    setMsg(`${barNo}마디를 ${showTime(t)} 에 고정했습니다.`);
  };

  const dragBar = (barNo: number, t: number) => {
    if (!map) return;
    setMap(pinBar(map, barNo, t));
  };

  // ---------------- 구성표 편집 ----------------
  const patchRange = (i: number, patch: Partial<SongMap["ranges"][number]>) =>
    setMap((m) => (m ? { ...m, ranges: m.ranges.map((r, k) => (k === i ? { ...r, ...patch } : r)) } : m));

  const removeRange = (i: number) =>
    setMap((m) => (m && m.ranges.length > 1 ? { ...m, ranges: m.ranges.filter((_, k) => k !== i) } : m));

  // 마디 번호를 손으로 고치면 순서가 어긋날 수 있다. 입력 중에는 그대로 두고(17 을 치려면
  // 1 을 먼저 거친다) 입력란을 떠날 때 정렬한다. 같은 마디가 둘이면 표시해 두고 저장을 막는다
  // (서버도 거절하지만, 어느 줄인지 여기서 보여야 고칠 수 있다).
  const sortRanges = () =>
    setMap((m) => (m ? { ...m, ranges: [...m.ranges].sort((a, b) => a.from_bar - b.from_bar) } : m));
  const dupBars = useMemo(() => {
    const seen = new Set<number>();
    const dup = new Set<number>();
    for (const r of map?.ranges ?? []) (seen.has(r.from_bar) ? dup : seen).add(r.from_bar);
    return dup;
  }, [map]);

  const addRow = (n: number) => {
    if (!map || !(n >= 1)) return;
    if (map.ranges.some((r) => r.from_bar === n)) {
      setMsg(`${n}마디는 이미 있습니다.`);
      return;
    }
    const prev = [...map.ranges].reverse().find((r) => r.from_bar <= n) ?? map.ranges[0];
    setMap({ ...map, ranges: [...map.ranges, emptyRange(n, prev)].sort((a, b) => a.from_bar - b.from_bar) });
    setMsg(`${n}마디를 추가했습니다.`);
  };

  const bulkAdd = () => {
    if (!map) return;
    const nums = [...new Set(bulk.split(/[^0-9]+/).filter(Boolean).map(Number))]
      .filter((n) => n >= 1)
      .sort((a, b) => a - b);
    if (!nums.length) {
      setMsg("마디 번호를 입력하세요. 예: 1/17/30/100");
      return;
    }
    let next = [...map.ranges];
    const skipped: number[] = [];
    for (const n of nums) {
      if (next.some((r) => r.from_bar === n)) {
        skipped.push(n);
        continue;
      }
      const prev = [...next].reverse().find((r) => r.from_bar <= n) ?? next[0];
      next.push(emptyRange(n, prev));
    }
    next.sort((a, b) => a.from_bar - b.from_bar);
    setMap({ ...map, ranges: next });
    setBulk("");
    setMsg(
      `${nums.length - skipped.length}개 추가` + (skipped.length ? ` (건너뜀: ${skipped.join(", ")})` : ""),
    );
  };

  const setAllBeats = (kind: "all" | "none" | "down") =>
    setMap((m) =>
      m
        ? {
            ...m,
            ranges: m.ranges.map((r) => ({
              ...r,
              click_beats:
                kind === "all" ? null : kind === "none" ? [] : (r.beats_per_bar || 4) > 1 ? [1] : null,
            })),
          }
        : m,
    );

  // ---------------- 저장 ----------------
  const save = async () => {
    if (!job || !map) return;
    if (locked) {
      // 잠긴 버전은 덮어쓰지 않는다 — 지금 내용을 내 새 버전으로
      const name = await ask({
        title: "새 버전으로 저장",
        message: "잠긴 버전은 덮어쓰지 않습니다. 지금 내용을 새 버전으로 저장합니다.",
        value: `${activeVer?.name ?? "버전"} 수정`,
        okText: "저장",
      });
      if (name === null) return;
      await verAction(() => api.createVersion(job.id, name, map), `'${name}' 버전으로 저장했습니다.`);
      return;
    }
    setBusy(true);
    setMsg("저장 중… (다운로드용 클릭 파일도 함께 만듭니다)");
    let saved = false;
    try {
      const r = await api.saveMap(job.id, map);
      setMsg(`저장 완료 — ♩=${r.bpm} · ${r.bars}마디 · 박자 ${r.beats}개`);
      saved = true;
      await load(job.id);
      onChanged();
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
    // 다 잡은 송 맵은 바로 잠가 두게 — 실수로 덮어쓰는 것을 막는 가장 쉬운 길
    if (
      saved &&
      mine &&
      (await confirmBox({
        title: "저장했습니다",
        message: "이 버전을 잠글까요? 덮어쓰기·삭제가 막히고, 풀 때 PIN 을 쓸 수 있습니다.",
        okText: "잠그기",
        cancelText: "나중에",
      }))
    )
      await lockActive();
  };

  /**
   * 1마디 1박(과 고정 마디)을 곡 전체의 실제 타격 위치에 맞춘다. 템포·마디는 그대로.
   * 저장하지 않고 화면에만 반영한다 — 들어 보고 저장하면 된다.
   */
  const align = async () => {
    if (!job || !map) return;
    setBusy(true);
    setMsg("박자 위치 맞추는 중…");
    try {
      const r = await api.alignMap(job.id, map);
      if (job.id !== jobIdRef.current) return;
      // 응답의 구성표를 통째로 쓰지 않고 기준 시각만 옮겨 온다 (편집 중인 다른 값 보존)
      const pinned = new Map(r.map.ranges.map((x) => [x.from_bar, x.anchor]));
      setMap({
        ...map,
        anchor: r.map.anchor,
        ranges: map.ranges.map((x) => (x.anchor != null && pinned.get(x.from_bar) != null ? { ...x, anchor: pinned.get(x.from_bar)! } : x)),
      });
      const parts = r.groups.map((g) => {
        const at = g.from_bar === 1 ? "1마디 1박" : `${g.from_bar}마디(고정)`;
        if (g.offset == null) return `${at} 그대로(근거 부족)`;
        const ms = Math.round(g.offset * 1000);
        return `${at} ${ms > 0 ? "+" : ""}${ms}ms`;
      });
      setMsg(`맞춤 — ${parts.join(" · ")} (${r.source} 기준). 들어 보고 저장하세요.`);
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const detect = async () => {
    if (!job) return;
    setBusy(true);
    setMsg("재검출 중…");
    try {
      const r = await api.detectMap(job.id);
      await load(job.id);
      onChanged();
      setMsg(`검출 완료 — ♩=${r.bpm} (${r.octave_note}, 원본 ${r.raw_bpm})`);
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  /**
   * 악보의 구간 표시·템포로 송 맵을 만들어 새 버전 '악보'로 저장한다 (지금 버전은 남는다).
   * 1마디 1박 위치는 지금 값(자동 추론 또는 손으로 잡은 값)을 쓴다 — 악보는 음원 어디서
   * 시작하는지 모른다. 반복으로 같은 구간이 연달아 나오면 한 구간으로 합친다.
   */
  const mapFromScore = (sc: ScoreData): SongMap | null => {
    if (!map) return null;
    const n = sc.order ? sc.order.length : sc.measures.length;
    const markAt = new Map(sc.marks.map((m) => [m.measure, m.text]));
    // 악보 분석은 박자표를 읽지 않아 구간 박자는 지금 송 맵에서 가장 많은 마디가 쓰는 박자로 한다.
    // 1마디 박자를 물려주면 1마디가 못갖춘마디(2/4 등)인 곡은 모든 구간이 그 박자가 되어 마디가 빨리 넘어간다.
    const count = new Map<string, number>();
    for (const b of bars) {
      const k = `${b.beats_per_bar}/${b.beat_unit}`;
      count.set(k, (count.get(k) ?? 0) + 1);
    }
    const main = [...count.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "4/4";
    const [mb, mu] = main.split("/").map(Number);
    const base = { ...map.ranges[0], beats_per_bar: mb, beat_unit: mu, click_beats: null };
    const ranges: MapRange[] = [];
    for (let b = 1; b <= n; b++) {
      const name = markAt.get(sc.order ? sc.order[b - 1] : b);
      if (!name) continue;
      if (ranges.length && ranges[ranges.length - 1].name === name) continue;
      ranges.push({ ...emptyRange(b, base), name, click_beats: null });
    }
    if (!ranges.length || ranges[0].from_bar !== 1) ranges.unshift({ ...emptyRange(1, base), click_beats: null });
    return { anchor: map.anchor, bpm: sc.tempo ?? map.bpm, ranges };
  };

  const [scoreData, setScoreData] = useState<ScoreData | null>(null);
  // 음표 악보 편집 창 (✏ 악보 편집 으로 연다)
  const [editorOpen, setEditorOpen] = useState(false);
  // 악보(PDF)가 있는 곡은 악보 칸에서 바로 편집한다
  const sheetEdit = !!scoreData && scoreData.measures.length > 0;
  const buildFromScore = async () => {
    if (!job || !scoreData) return;
    const m = mapFromScore(scoreData);
    if (!m) return;
    const names = new Set(versions.map((v) => v.name));
    let name = "악보";
    for (let k = 2; names.has(name); k++) name = `악보 ${k}`;
    if (
      !(await confirmBox({
        title: "악보로 송 맵 만들기",
        message:
          `새 버전 '${name}' 에 저장합니다 (지금 버전은 그대로 남습니다). ` +
          `구간 ${m.ranges.length}개 · ♩=${m.bpm} · 1마디 1박은 지금 값(${showTime(m.anchor)})을 씁니다.`,
        okText: "만들기",
      }))
    )
      return;
    void verAction(
      () => api.createVersion(job.id, name, m),
      `새 버전 ${name} 을 만들었습니다 — 1마디 1박 위치가 맞는지 확인하세요.`,
    );
  };

  const verAction = async (fn: () => Promise<unknown>, note: string) => {
    if (!job) return;
    setBusy(true);
    try {
      await fn();
      await load(job.id);
      onChanged();
      setMsg(note);
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
      {!job ? (
        <SongPicker jobs={jobs} title="송 맵 — 곡 고르기" onPick={setJobId} />
      ) : !map ? (
        <div className="panel">
          <PickedSong job={job} onBack={() => setJobId("")} />
          {msg && <div className="meta">{msg}</div>}
        </div>
      ) : null}

      {job && map && (
        <>
          {/* 재생 화면은 재생·플레이리스트와 같은 것. 송 맵 도구(파형·악보 관리·편집)만 끼워 넣는다 */}
          <PlayView
            job={job}
            engine={engine}
            bars={bars}
            duration={duration}
            loop={playLoop}
            onChanged={onChanged}
            onAiDone={() => {
              onChanged();
              void load(job.id);
            }}
            inMap
            arrows={!editorOpen}
            editChords={editChords}
            onEditChords={(on) => {
              setEditChords(on);
              if (on) setEditorOpen(false);
            }}
            header={
              <>
                <PickedSong job={job} onBack={() => setJobId("")} />
                {payload && (
                  <div className="meta">
                    길이 {showTime(duration)} · {bars.length}마디
                    {payload.octave_note ? ` · ${payload.octave_note}` : ""}
                    {payload.raw_bpm ? ` (검출 원본 ${payload.raw_bpm})` : ""}
                  </div>
                )}
              </>
            }
            tools={
              <div className="panel">
                <div className="modebar">
                  {(
                    [
                      ["seek", "이동"],
                      ["tap", "첫박 찍기"],
                      ["drag", "마디 끌기"],
                      ["loop", "구간 반복"],
                    ] as [WaveMode, string][]
                  ).map(([m, label]) => (
                    <button
                      key={m}
                      className={`ghost${mode === m ? " on" : ""}`}
                      onClick={() => setMode(m)}
                    >
                      {label}
                    </button>
                  ))}
                  <span className="meta">|</span>
                  <span className="meta">파형</span>
                  <select
                    style={{ width: 104 }}
                    value={stem}
                    onChange={(e) => setStem(e.target.value)}
                    title="파형에 그릴 트랙"
                  >
                    {stems.map((k) => (
                      <option key={k} value={k}>
                        {STEM_LABEL[k] ?? k}
                      </option>
                    ))}
                  </select>
                  <span style={{ flex: 1 }} />
                  {loop && (
                    <button className="ghost" onClick={() => setLoopRegion(null)}>
                      반복 해제 ({showTime(loop.start)}~{showTime(loop.end)})
                    </button>
                  )}
                </div>

                {/* key 로 곡마다 새로 만든다 — 안 그러면 이전 곡에서 확대한 보기 창이 남아
                    짧은 곡으로 바꿨을 때 끝을 지난 빈 구간을 보게 된다 */}
                <Waveform
                  key={job.id}
                  stemLabel={STEM_LABEL[stem] ?? stem}
                  peaks={peaks}
                  duration={duration}
                  currentTime={engine.time}
                  playing={engine.playing}
                  bars={bars}
                  loop={loop}
                  mode={mode}
                  onSeek={engine.seek}
                  onTapDownbeat={tapDownbeat}
                  onDragBar={dragBar}
                  onLoopChange={setLoopRegion}
                />
              </div>
            }
            sheetTools={
              <ScorePanel
                jobId={job.id}
                onScore={setScoreData}
                onLibrary={onChanged}
              >
                <button
                  className="ghost"
                  disabled={busy || !canEdit || !scoreData?.marks.length}
                  onClick={() => void buildFromScore()}
                  title={
                    !scoreData
                      ? "먼저 이 곡의 악보 PDF 를 올려 주세요."
                      : !scoreData.marks.length
                        ? "악보에서 구간 표시(Intro·A·サビ 같은 상자)를 찾지 못했습니다. 송 맵을 직접 만들어 주세요."
                        : busy
                          ? "다른 작업이 끝나길 기다리는 중입니다."
                          : `악보의 구간 ${scoreData.marks.length}개로 송 맵을 만들어 새 버전에 저장합니다.`
                  }
                >
                  악보로 송 맵 만들기
                </button>
                <ScorePdfButton jobId={job.id} name={job.folder ?? job.title ?? "악보"} />
                {!(editorOpen && sheetEdit) && (
                  <button className={`ghost${editorOpen ? " on" : ""}`} onClick={() => {
                    setEditorOpen((v) => !v);
                    setEditChords(false);
                  }}
                    title={sheetEdit ? "이 악보에서 바로 마디를 고칩니다" : "음표 악보 편집 창 열기/닫기"}>
                    ✏ 악보 편집
                  </button>
                )}
              </ScorePanel>
            }
            sheet={
              // 악보가 있으면 악보 자리에서 바로 편집 (같은 악보를 두 번 그리지 않는다)
              editorOpen && sheetEdit ? (
                <NotationEditor
                  inline
                  onDone={() => setEditorOpen(false)}
                  job={job}
                  score={scoreData}
                  bars={bars}
                  bar={barAtTime(bars, engine.time)?.bar ?? 1}
                  map={map}
                  engine={engine}
                  onSeek={(b) => {
                    const t = bars.find((x) => x.bar === b)?.start;
                    if (t != null) engine.seek(t);
                  }}
                  onPlayFrom={(b) => {
                    const t = bars.find((x) => x.bar === b)?.start;
                    if (t != null) mixer.current?.playFrom(t, loop);
                  }}
                  onApplyMap={(m) => {
                    setMap(m);
                    setMsg("악보의 박자·구간으로 송 맵을 바꿨습니다 — 아래 구성표에서 확인하고 저장하세요.");
                  }}
                />
              ) : undefined
            }
          />

          {/* 악보가 없으면: 음표 악보 편집 — 필요할 때만 떠 있는 창으로 (재생 막대 위) */}
          {editorOpen && !sheetEdit &&
            createPortal(
              <div className="float-editor" role="dialog" aria-label="악보 편집">
                <div className="float-editor-head">
                  <b>악보 편집</b>
                  <span style={{ flex: 1 }} />
                  <button className="ghost" onClick={() => setEditorOpen(false)} aria-label="닫기">✕</button>
                </div>
                <div className="float-editor-body">
          <NotationEditor
            job={job}
            score={scoreData}
            bars={bars}
            bar={barAtTime(bars, engine.time)?.bar ?? 1}
            map={map}
            engine={engine}
            onSeek={(b) => {
              const t = bars.find((x) => x.bar === b)?.start;
              if (t != null) engine.seek(t);
            }}
            onPlayFrom={(b) => {
              const t = bars.find((x) => x.bar === b)?.start;
              if (t != null) mixer.current?.playFrom(t, loop);
            }}
            onApplyMap={(m) => {
              setMap(m);
              setMsg("악보의 박자·구간으로 송 맵을 바꿨습니다 — 아래 구성표에서 확인하고 저장하세요.");
            }}
          />
                </div>
              </div>,
              document.body,
            )}

          <div className="panel">
            {stale && (
              <div className="updatebar">
                다른 기기에서 이 곡의 송 맵이 바뀌었습니다. 지금 화면에는 저장 안 한 편집이 있습니다.
                <button onClick={() => job && void load(job.id)}>다시 불러오기 (편집 버림)</button>
              </div>
            )}
            <div className="vertabs">
              {versions.map((v) => (
                <button
                  key={v.id}
                  className="vertab"
                  aria-selected={v.id === active}
                  disabled={!canEdit && v.id !== active}
                  onClick={() =>
                    v.id !== active &&
                    verAction(() => api.activateVersion(job.id, v.id), "버전을 전환했습니다.")
                  }
                >
                  {v.locked ? "🔒 " : ""}
                  {v.name}
                </button>
              ))}
              <span style={{ flex: 1 }} />
              {active && activeVer && (
                locked ? (
                  <button
                    className="ghost on"
                    disabled={!canEdit}
                    onClick={() => void unlockActive()}
                    title={`${activeVer.owner_name ?? "관리자"} 이(가) 잠근 버전. ${activeVer.has_pin ? "PIN 으로 풉니다." : "만든 사람만 풀 수 있습니다."}`}
                  >
                    🔒 잠김 — 풀기
                  </button>
                ) : (
                  mine && (
                    <button
                      className="ghost"
                      disabled={!canEdit}
                      onClick={() => void lockActive()}
                      title="이 버전을 잠급니다. 덮어쓰기·이름 변경·삭제·재검출·이력 복원이 막힙니다. 다른 사람은 '새 버전' 으로 복사해 편집할 수 있습니다."
                    >
                      🔓 잠그기
                    </button>
                  )
                )
              )}
              <button
                className="ghost"
                disabled={!canEdit}
                onClick={async () => {
                  const name = await ask({ title: "+ 새 버전", message: "지금 화면 내용을 복사해 새 버전을 만듭니다.", value: "연습용", okText: "만들기" });
                  if (name != null)
                    verAction(() => api.createVersion(job.id, name, map), `'${name}' 버전 생성`);
                }}
              >
                + 새 버전
              </button>
              {active && (
                <button
                  className="ghost"
                  disabled={!canEdit || locked}
                  onClick={async () => {
                    const cur = versions.find((v) => v.id === active);
                    const name = await ask({ title: "버전 이름", value: cur?.name ?? "", okText: "바꾸기" });
                    if (name != null)
                      verAction(() => api.renameVersion(job.id, active, name), "이름 변경");
                  }}
                >
                  이름 변경
                </button>
              )}
              {versions.length > 1 && active && (
                <button
                  className="ghost"
                  disabled={!canEdit || locked}
                  onClick={async () => {
                    if (
                      await confirmBox({
                        title: `'${activeVer?.name ?? ""}' 버전 삭제`,
                        message: "이 버전과 그 메트로놈 파일을 지웁니다.",
                        okText: "삭제",
                        danger: true,
                      })
                    )
                      void verAction(() => api.deleteVersion(job.id, active), "버전 삭제");
                  }}
                >
                  삭제
                </button>
              )}
              {!!payload?.history?.length && (
                <button
                  className="ghost"
                  disabled={!canEdit || locked}
                  onClick={async () => {
                    const pick = await choose({
                      title: "이력에서 되돌리기",
                      message: "지금 버전을 이 이력의 구성표로 바꿉니다 (지금 것은 다시 이력에 남습니다).",
                      items: payload.history.map((h) => ({
                        label: `${h.index + 1}. ♩=${h.bpm} · 구간 ${h.ranges}개`,
                        sub: h.names?.length ? h.names.join(" / ") : undefined,
                        value: h.index,
                      })),
                    });
                    if (pick != null) void verAction(() => api.restoreMap(job.id, pick), "이력에서 되돌림");
                  }}
                >
                  이력 {payload.history.length}
                </button>
              )}
            </div>

            <div className="row" style={{ marginBottom: 12 }}>
              <div>
                <label>1마디 1박 위치</label>
                <div className="anchorrow">
                  <TimeInput value={map.anchor} onChange={(v) => setMap({ ...map, anchor: v })} />
                  <button className="ghost" onClick={() => setMap({ ...map, anchor: +engine.time.toFixed(3) })}>
                    현재
                  </button>
                  {[-1, 1].map((d) => (
                    <button
                      key={d}
                      className="ghost"
                      title={`1마디 1박을 한 박 ${d < 0 ? "앞으로" : "뒤로"} 옮깁니다. 클릭 간격은 같고 마디 첫 박(높은 음)과 마디 번호가 한 박씩 움직입니다.`}
                      onClick={() => {
                        const r0 = map.ranges[0];
                        const step = stepOf(r0?.bpm || map.bpm, r0?.beat_unit || 4);
                        const at = +(map.anchor + d * step).toFixed(4);
                        if (at >= 0) setMap({ ...map, anchor: at });
                      }}
                    >
                      {d < 0 ? "−1박" : "+1박"}
                    </button>
                  ))}
                  <button
                    className="ghost"
                    title="템포는 그대로 두고, 곡 전체의 드럼 타격에 맞춰 1마디 1박(과 고정 마디)을 미세 조정합니다"
                    onClick={align}
                    disabled={busy || !canEdit}
                  >
                    자동 맞춤
                  </button>
                </div>
              </div>
              <div>
                <label>기본 BPM (♩)</label>
                <input
                  type="number"
                  min={20}
                  max={400}
                  step={0.01}
                  value={map.bpm}
                  onChange={(e) => setMap({ ...map, bpm: Number(e.target.value) || map.bpm })}
                />
              </div>
            </div>

            <div className="modebar">
              <span className="meta">일괄 입력</span>
              <input
                style={{ flex: 1, minWidth: 180 }}
                value={bulk}
                onChange={(e) => setBulk(e.target.value)}
                placeholder="1/17/30/100/102/103"
                onKeyDown={(e) => e.key === "Enter" && bulkAdd()}
              />
              <button className="ghost" onClick={bulkAdd}>
                한번에 추가
              </button>
              <span style={{ flex: 1 }} />
              <span className="meta">클릭 박</span>
              <button className="ghost" onClick={() => setAllBeats("none")}>전체 끄기</button>
              <button className="ghost" onClick={() => setAllBeats("down")}>첫 박만</button>
              <button className="ghost" onClick={() => setAllBeats("all")}>전체 켜기</button>
            </div>

            <div className="tblwrap">
              <table className="grid">
                <thead>
                  <tr>
                    <th style={{ width: 82 }}>마디</th>
                    <th style={{ width: 96 }}>시각</th>
                    <th>이름</th>
                    <th style={{ width: 106 }}>박자</th>
                    <th style={{ width: 86 }}>BPM</th>
                    <th style={{ width: 150 }}>클릭할 박</th>
                    <th style={{ width: 120 }}>적용 범위</th>
                    <th style={{ width: 200 }} />
                  </tr>
                </thead>
                <tbody>
                  {map.ranges.map((r, i) => {
                    const t = bars.find((b) => b.bar === r.from_bar)?.start;
                    const until = map.ranges[i + 1] ? `${map.ranges[i + 1].from_bar - 1}마디까지` : "끝까지";
                    return (
                      <tr key={i} className={dupBars.has(r.from_bar) ? "dup" : undefined}>
                        <td>
                          <input
                            type="number"
                            min={1}
                            value={r.from_bar}
                            disabled={i === 0}
                            title={dupBars.has(r.from_bar) ? "같은 마디가 두 번 지정되었습니다" : undefined}
                            onChange={(e) => patchRange(i, { from_bar: Math.max(1, Number(e.target.value) || 1) })}
                            onBlur={sortRanges}
                          />
                        </td>
                        <td className="meta">
                          {r.anchor != null ? (
                            <span className="pinned">📌 {showTime(r.anchor)}</span>
                          ) : t != null ? (
                            showTime(t)
                          ) : (
                            "—"
                          )}
                        </td>
                        <td>
                          <input
                            value={r.name}
                            placeholder="Intro / Verse / Chorus…"
                            onChange={(e) => patchRange(i, { name: e.target.value })}
                          />
                        </td>
                        <td>
                          <div className="sig">
                            <select
                              value={r.beats_per_bar}
                              onChange={(e) => patchRange(i, { beats_per_bar: Number(e.target.value) })}
                            >
                              {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 16].map((n) => (
                                <option key={n}>{n}</option>
                              ))}
                            </select>
                            <span>/</span>
                            <select
                              value={r.beat_unit}
                              onChange={(e) => patchRange(i, { beat_unit: Number(e.target.value) })}
                            >
                              {[2, 4, 8, 16].map((n) => (
                                <option key={n}>{n}</option>
                              ))}
                            </select>
                          </div>
                        </td>
                        <td>
                          <input
                            type="number"
                            min={20}
                            max={400}
                            step={0.01}
                            value={r.bpm ?? ""}
                            placeholder="기본"
                            onChange={(e) =>
                              patchRange(i, { bpm: e.target.value === "" ? null : Number(e.target.value) })
                            }
                          />
                        </td>
                        <td>
                          <div className="beatsel">
                            {Array.from({ length: r.beats_per_bar || 4 }, (_, k) => {
                              const on = r.click_beats == null || r.click_beats.includes(k + 1);
                              return (
                                <button
                                  key={k}
                                  className={`ghost${on ? " on" : ""}`}
                                  onClick={() => {
                                    const n = r.beats_per_bar || 4;
                                    const cur = new Set(
                                      r.click_beats == null
                                        ? Array.from({ length: n }, (_, x) => x + 1)
                                        : r.click_beats,
                                    );
                                    cur.has(k + 1) ? cur.delete(k + 1) : cur.add(k + 1);
                                    const picked = [...cur].filter((x) => x >= 1 && x <= n).sort((a, b) => a - b);
                                    patchRange(i, { click_beats: picked.length === n ? null : picked });
                                  }}
                                >
                                  {k + 1}
                                </button>
                              );
                            })}
                          </div>
                        </td>
                        <td className="meta">
                          {r.from_bar}~{until}
                        </td>
                        <td>
                          <div className="rowbtns">
                            <button
                              className="ghost"
                              onClick={() => {
                                if (t == null) return;
                                setLoopRegion(null);
                                // 듣고 있으면 그 자리로 옮겨 계속, 멈춰 있으면 예비박부터
                                if (engine.playing) engine.seek(t);
                                else mixer.current?.playFrom(t, null);
                              }}
                              title="이 구간 첫 마디부터 재생 (멈춰 있으면 예비박부터)"
                            >
                              ▶
                            </button>
                            {(() => {
                              const toBar = map.ranges[i + 1]
                                ? map.ranges[i + 1].from_bar - 1
                                : bars[bars.length - 1]?.bar ?? r.from_bar;
                              const lp = loopFor(r.from_bar, toBar);
                              const on = sameLoop(loop, lp);
                              return (
                                <button
                                  className={`ghost${on ? " on" : ""}`}
                                  disabled={!lp}
                                  onClick={() => {
                                    if (!lp) return;
                                    if (on) return setLoopRegion(null);
                                    const region = { start: lp.start, end: lp.end };
                                    setLoopRegion(region);
                                    setMsg(`${r.name || `${r.from_bar}마디`} 반복 — ${lp.fromBar}~${lp.toBar}마디`);
                                    mixer.current?.playFrom(region.start, region);
                                  }}
                                  title={
                                    lp
                                      ? `${lp.fromBar}~${lp.toBar}마디 반복 재생 (구간 2마디 전부터 다음 구간 첫 마디까지, 예비박부터)`
                                      : ""
                                  }
                                >
                                  반복
                                </button>
                              );
                            })()}
                            <button
                              className="ghost"
                              onClick={() =>
                                patchRange(i, { anchor: r.anchor != null ? null : +engine.time.toFixed(3) })
                              }
                              title={
                                r.anchor != null
                                  ? "고정 해제 — 다시 1마디 1박과 BPM 으로 이어서 계산합니다"
                                  : "이 구간 첫 마디를 지금 재생 위치에 못 박습니다. 연주 템포가 흔들려 뒤로 갈수록 마디선이 밀릴 때, 첫 박이 들리는 자리에서 멈추고 누르세요."
                              }
                            >
                              {r.anchor != null ? "해제" : "고정"}
                            </button>
                            {i > 0 && (
                              <button
                                className="ghost"
                                onClick={() => removeRange(i)}
                                title="이 구간 줄을 지웁니다. 그 마디들은 앞 구간 설정(이름·박자·BPM·클릭)을 이어받습니다. 저장해야 남습니다."
                              >
                                삭제
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <div className="actions">
              <span className="meta">마디</span>
              <input
                type="number"
                min={1}
                style={{ width: 84 }}
                value={addBar}
                onChange={(e) => setAddBar(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    addRow(parseInt(addBar, 10));
                    setAddBar("");
                  }
                }}
              />
              <button
                className="ghost"
                onClick={() => {
                  addRow(parseInt(addBar, 10));
                  setAddBar("");
                }}
              >
                추가
              </button>
              <button className="ghost" onClick={detect} disabled={busy || !canEdit || locked}>
                자동 재검출
              </button>
              <span style={{ flex: 1 }} />
              {dupBars.size > 0 && (
                <span className="err">
                  {[...dupBars].sort((a, b) => a - b).join(", ")}마디가 중복됩니다
                </span>
              )}
              <button
                onClick={save}
                disabled={busy || !canEdit || dupBars.size > 0}
                title={
                  locked
                    ? "잠긴 버전은 덮어쓰지 않습니다. 지금 내용을 새 버전으로 저장합니다."
                    : "메트로놈은 저장하지 않아도 편집한 대로 바로 들립니다. 저장하면 맵이 남고 다운로드용 클릭 파일이 갱신됩니다."
                }
              >
                {locked ? "새 버전으로 저장" : "저장"}
              </button>
            </div>
            {!canEdit && (
              <div className="meta" style={{ marginTop: 8 }}>
                보기 전용 기기라 구성표를 저장할 수 없습니다. 편집한 메트로놈은 이 화면에서만 들립니다.
              </div>
            )}
            {canEdit && locked && (
              <div className="meta" style={{ marginTop: 8 }}>
                🔒 {activeVer?.owner_name ?? "관리자"} 이(가) 잠근 버전입니다. 표를 고쳐 들어볼 수는 있고, 저장은 새 버전으로 됩니다.
              </div>
            )}
            {msg && <div className="meta" style={{ marginTop: 8 }}>{msg}</div>}
          </div>
        </>
      )}
    </div>
  );
}

/** 특정 마디를 절대 시각에 고정한다. 그 마디의 구간이 없으면 만든다. */
function pinBar(map: SongMap, barNo: number, t: number): SongMap {
  const at = +t.toFixed(3);
  if (barNo <= 1) return { ...map, anchor: at, ranges: map.ranges };
  const idx = map.ranges.findIndex((r) => r.from_bar === barNo);
  if (idx >= 0) {
    return { ...map, ranges: map.ranges.map((r, k) => (k === idx ? { ...r, anchor: at } : r)) };
  }
  const prev = [...map.ranges].reverse().find((r) => r.from_bar <= barNo) ?? map.ranges[0];
  const next = { ...emptyRange(barNo, prev), anchor: at };
  return { ...map, ranges: [...map.ranges, next].sort((a, b) => a.from_bar - b.from_bar) };
}

export { stepOf };
