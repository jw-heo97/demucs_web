import { useEffect, useMemo, useState } from "react";
import { useAudioEngine } from "../hooks/useAudioEngine";
import { barsFromMap } from "../lib/songmap";
import type { Job } from "../types";
import { PlayView, usePlayLoop } from "./PlayView";
import { PickedSong, SongPicker } from "./SongPicker";

interface Props {
  jobs: Job[];
  onChanged: () => void;
  /** 보관함에서 고른 곡 (n 은 같은 곡을 다시 골라도 알아채게) */
  pick: { id: string; n: number } | null;
  /** 이 곡의 송 맵 편집으로 */
  onOpenMap: (id: string, chords?: boolean) => void;
  /** 이 곡으로 합주 방을 연다 */
  onEnsemble: (id: string) => void;
  /** 고른 곡을 바깥에 알려 탭을 오가도 그 곡으로 돌아오게 한다 ("" = 목록) */
  onPickSong: (id: string) => void;
}

/**
 * 연습용 재생 창. 보관함에서 곡을 누르면 여기로 온다.
 * 악보가 있으면 한 쪽 전체를 보여주고, 마디를 끌어 구간 반복, 파트 버튼으로 파트 반복을 한다.
 * 악보가 없으면 마디 칸으로 같은 일을 한다. 구성표 편집은 송 맵에서.
 */
export function PlayerTab({ jobs, onChanged, pick, onOpenMap, onEnsemble, onPickSong }: Props) {
  const [jobId, setJobId] = useState(pick?.id ?? "");
  useEffect(() => {
    if (pick) setJobId(pick.id);
  }, [pick]);
  const job = useMemo(() => jobs.find((j) => j.id === jobId && j.status === "done") ?? null, [jobs, jobId]);
  const choose = (id: string) => {
    setJobId(id);
    onPickSong(id);
  };

  const engine = useAudioEngine(job);
  const duration = job?.duration || engine.duration || 0;
  const bars = useMemo(() => (job ? barsFromMap((job.songmap as never) ?? null, duration) : []), [job, duration]);
  const loop = usePlayLoop(engine, bars, duration, job?.id ?? null);

  if (!job) return <SongPicker jobs={jobs} title="재생할 곡" onPick={choose} />;
  return (
    <div>
      <PlayView
        job={job}
        engine={engine}
        bars={bars}
        duration={duration}
        loop={loop}
        onChanged={onChanged}
        onEditChords={() => onOpenMap(job.id, true)}
        header={
          <PickedSong job={job} onBack={() => choose("")}>
            <button className="ghost" onClick={() => onEnsemble(job.id)} title="여러 기기가 이 곡을 같은 순간에 재생합니다">
              합주
            </button>
            <button className="ghost" onClick={() => onOpenMap(job.id)} title="이 곡의 구성표(마디·구간·박자) 편집">
              송 맵 편집
            </button>
          </PickedSong>
        }
      />
    </div>
  );
}
