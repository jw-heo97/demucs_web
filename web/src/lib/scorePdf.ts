/**
 * 화면에 보이는 악보 그대로 PDF 로: 원본 쪽 그림 + 송 맵에서 고친 마디(덮개) + 펜 필기.
 * 쪽마다 캔버스에 그려 JPEG 로 굳히고, 쪽 크기(원본 PDF 의 pt)대로 한 파일에 묶는다.
 * PDF 는 그림만 들어가는 단순한 구조라 라이브러리 없이 직접 쓴다.
 */
import { api } from "../api";
import { measureOfBar, patchDeco, PATCH_ABOVE, PATCH_SPAN } from "../components/ScoreView";
import type { InkDoc, ScoreData } from "../types";
import type { Notation } from "./notation";

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((ok, fail) => {
    const im = new Image();
    im.onload = () => ok(im);
    im.onerror = () => fail(new Error("악보 그림을 불러오지 못했습니다"));
    im.src = src;
  });
}

/** 덮개 SVG 를 그림으로 (화면과 같은 drawMeasurePatch) */
async function patchImage(
  draw: typeof import("./drawNotation").drawMeasurePatch,
  m: Notation["measures"][number],
  aspect: number,
  deco: ReturnType<typeof patchDeco>,
  wPx: number,
  hPx: number,
): Promise<HTMLImageElement | null> {
  const box = document.createElement("div");
  box.style.cssText = "position:fixed;left:-99999px;top:0;width:" + wPx + "px;height:" + hPx + "px";
  document.body.appendChild(box);
  try {
    draw(box, m, aspect, deco);
    const svg = box.querySelector("svg");
    if (!svg) return null;
    svg.setAttribute("xmlns", "http://www.w3.org/2000/svg");
    svg.setAttribute("width", String(wPx));
    svg.setAttribute("height", String(hPx));
    const url = URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(svg)], { type: "image/svg+xml" }));
    try {
      return await loadImage(url);
    } finally {
      URL.revokeObjectURL(url);
    }
  } catch {
    return null; // 못 그린 마디는 원본 그대로
  } finally {
    box.remove();
  }
}

/** 한 쪽을 캔버스에 그려 JPEG 바이트로 */
async function renderPage(
  score: ScoreData,
  pi: number,
  notation: Notation | null,
  ink: InkDoc | null,
  firstBarOf: Map<number, number>,
  draw: typeof import("./drawNotation").drawMeasurePatch,
): Promise<{ jpg: Uint8Array; w: number; h: number; pw: number; ph: number }> {
  const pg = score.pages[pi];
  const img = await loadImage(api.fileUrl(score.page_urls[pi]));
  const W = img.naturalWidth;
  const H = img.naturalHeight;
  const s = W / pg.w; // 쪽 좌표(pt) → 그림 픽셀
  const c = document.createElement("canvas");
  c.width = W;
  c.height = H;
  const g = c.getContext("2d")!;
  g.fillStyle = "#fff";
  g.fillRect(0, 0, W, H);
  g.drawImage(img, 0, 0);

  if (notation) {
    for (let mi = 0; mi < score.measures.length; mi++) {
      const ms = score.measures[mi];
      const b = firstBarOf.get(mi);
      const nm = b != null ? notation.measures[b - 1] : undefined;
      if (ms.page !== pi || !nm?.edited) continue;
      // 화면(ScoreSheet)의 덮개와 같은 자리·크기
      const h = ms.bot - ms.top;
      const x0 = (ms.x0 + h * 0.06) * s;
      const w = (ms.x1 - ms.x0 - h * 0.12) * s;
      const top = (ms.top - h * PATCH_ABOVE) * s;
      const ph = h * PATCH_SPAN * s;
      g.fillStyle = "#fff";
      g.fillRect(x0, top, w, ph);
      const pim = await patchImage(draw, nm, w / ph, patchDeco(score, mi, notation, b!), Math.round(w), Math.round(ph));
      if (pim) g.drawImage(pim, x0, top, w, ph);
    }
  }

  // 펜 필기 (좌표·굵기는 쪽 기준 0~1)
  for (const st of ink?.pages[String(pi)] ?? []) {
    g.strokeStyle = st.c;
    g.lineWidth = Math.max(1, st.w * W);
    g.lineCap = "round";
    g.lineJoin = "round";
    g.beginPath();
    st.p.forEach(([x, y], i) => (i ? g.lineTo(x * W, y * H) : g.moveTo(x * W, y * H)));
    if (st.p.length === 1) g.lineTo(st.p[0][0] * W + 0.1, st.p[0][1] * H);
    g.stroke();
  }

  const blob = await new Promise<Blob>((ok, fail) =>
    c.toBlob((b) => (b ? ok(b) : fail(new Error("쪽 그림을 만들지 못했습니다"))), "image/jpeg", 0.92),
  );
  return { jpg: new Uint8Array(await blob.arrayBuffer()), w: pg.w, h: pg.h, pw: W, ph: H };
}

/** JPEG 쪽들 → PDF (쪽마다 그림 하나를 쪽 크기 그대로) */
function buildPdf(pages: { jpg: Uint8Array; w: number; h: number; pw: number; ph: number }[]): Blob {
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [];
  const offsets: number[] = [];
  let pos = 0;
  const put = (x: string | Uint8Array) => {
    const b = typeof x === "string" ? enc.encode(x) : x;
    parts.push(b);
    pos += b.length;
  };
  put("%PDF-1.4\n%\xE2\xE3\xCF\xD3\n");
  const n = pages.length;
  // 1: 카탈로그, 2: 쪽 목록, 쪽 i 마다 (3+3i: 쪽, 4+3i: 내용, 5+3i: 그림)
  const obj = (id: number, body: string | Uint8Array[]) => {
    offsets[id] = pos;
    put(`${id} 0 obj\n`);
    if (typeof body === "string") put(body);
    else body.forEach(put);
    put("\nendobj\n");
  };
  obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
  obj(2, `<< /Type /Pages /Count ${n} /Kids [${pages.map((_, i) => `${3 + 3 * i} 0 R`).join(" ")}] >>`);
  pages.forEach((p, i) => {
    const id = 3 + 3 * i;
    const W = p.w.toFixed(2);
    const H = p.h.toFixed(2);
    obj(id, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /XObject << /Im0 ${id + 2} 0 R >> >> /Contents ${id + 1} 0 R >>`);
    const content = `q ${W} 0 0 ${H} 0 0 cm /Im0 Do Q`;
    obj(id + 1, `<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
    obj(id + 2, [
      enc.encode(`<< /Type /XObject /Subtype /Image /Width ${p.pw} /Height ${p.ph} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${p.jpg.length} >>\nstream\n`),
      p.jpg,
      enc.encode("\nendstream"),
    ]);
  });
  const total = 3 + 3 * n;
  const xref = pos;
  put(`xref\n0 ${total}\n0000000000 65535 f \n`);
  for (let id = 1; id < total; id++) put(`${String(offsets[id]).padStart(10, "0")} 00000 n \n`);
  put(`trailer\n<< /Size ${total} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  return new Blob(parts as BlobPart[], { type: "application/pdf" });
}

/**
 * 지금 고른 악보를 화면 그대로 PDF 로 만든다. 악보·음표 악보·필기는 서버에서 새로 읽는다
 * (다른 기기에서 고친 것까지 들어가게).
 */
export async function exportScorePdf(jobId: string, onProgress?: (done: number, total: number) => void): Promise<Blob> {
  const [score, notation, ink, mod] = await Promise.all([
    api.score(jobId),
    api.notation(jobId).catch(() => null),
    api.scoreInk(jobId).catch(() => null),
    import("./drawNotation"),
  ]);
  if (!score?.pages.length) throw new Error("이 곡에 악보가 없습니다");
  const firstBarOf = new Map<number, number>();
  const nb = score.order ? score.order.length : score.measures.length;
  for (let b = 1; b <= nb; b++) {
    const k = measureOfBar(score, b);
    if (k != null && !firstBarOf.has(k)) firstBarOf.set(k, b);
  }
  const out: { jpg: Uint8Array; w: number; h: number; pw: number; ph: number }[] = [];
  for (let pi = 0; pi < score.pages.length; pi++) {
    onProgress?.(pi, score.pages.length);
    out.push(await renderPage(score, pi, notation, ink, firstBarOf, mod.drawMeasurePatch));
  }
  onProgress?.(score.pages.length, score.pages.length);
  return buildPdf(out);
}

/** 받기 (파일 이름은 곡 제목) */
export function saveBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name.replace(/[\\/:*?"<>|]/g, "_");
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 10000);
}
