import { useState } from "react";

/** 화면에 보이는 악보 그대로(원본 + 고친 마디 + 필기) PDF 로 받기 */
export function ScorePdfButton({ jobId, name }: { jobId: string; name: string }) {
  const [busy, setBusy] = useState("");
  const [err, setErr] = useState("");
  async function run() {
    setErr("");
    setBusy("준비 중…");
    try {
      const { exportScorePdf, saveBlob } = await import("../lib/scorePdf");
      const blob = await exportScorePdf(jobId, (d, t) => setBusy(`${d}/${t}쪽`));
      saveBlob(blob, `${name} - 악보.pdf`);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy("");
    }
  }
  return (
    <>
      <button className="ghost" disabled={!!busy} onClick={() => void run()}
        title="원본 악보에 송 맵에서 고친 마디와 펜 필기를 얹은, 화면 그대로의 악보를 PDF 로 받습니다">
        {busy ? `PDF 만드는 중 ${busy}` : "⬇ PDF"}
      </button>
      {err && <span className="err">{err}</span>}
    </>
  );
}
