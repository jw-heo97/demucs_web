"""작업 PC (ROLE=worker): 서버에서 분리 작업을 받아 이 PC 의 GPU 로 처리하고 결과를 올린다.

서버(ROLE=server, 상시 켜진 곳)는 웹·보관함만 맡고, 무거운 일은 여기서 한다:
  - YouTube 다운로드 — 데이터센터 IP 는 YouTube 가 막으므로 집 회선에서 받는다
  - Demucs 분리 · BPM · 메트로놈 · 재생용 mp3
  - 이미 있는 곡에 스템 추가

흐름: GET /api/worker/next (오래 물고 기다림) → 처리하며 POST /api/worker/progress
      → 결과 폴더를 tar 로 POST /api/worker/result. 이 PC 가 꺼져 있으면 서버의 작업은 기다린다.

실행: docker compose --profile worker up -d worker   (.env 에 SERVER_URL, WORKER_TOKEN)
"""
from __future__ import annotations

import json
import os
import shutil
import tarfile
import threading
import time
import traceback
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

import separator
from config import OUTPUT_DIR, SERVER_URL, WORK_DIR, WORKER_TOKEN
from jobs import Job, JobStore

HEADERS = {"X-Worker-Token": WORKER_TOKEN}


def log(*a) -> None:
    print(time.strftime("%H:%M:%S"), "[worker]", *a, flush=True)


def call(method: str, path: str, body: dict | None = None, timeout: float = 30.0):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(SERVER_URL + path, data=data, method=method,
                                 headers={**HEADERS, **({"Content-Type": "application/json"} if data else {})})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        raw = r.read()
        return r.status, (json.loads(raw) if raw else None)


class Reporter:
    """처리하는 동안 2초마다 진행 상황을 서버에 알린다. 서버가 모른다고 하면 cancelled 가 켜진다."""

    def __init__(self, item: str, read):
        self.item, self.read = item, read
        self.cancelled = False
        self._stop = threading.Event()
        self._t = threading.Thread(target=self._loop, daemon=True)
        self._t.start()

    def _loop(self) -> None:
        while not self._stop.wait(2.0):
            self.send(**self.read())

    def send(self, **kw) -> None:
        try:
            _, r = call("POST", "/api/worker/progress", {"item": self.item, **kw}, timeout=15)
            if r and r.get("ok") is False:
                self.cancelled = True
        except Exception as e:  # noqa: BLE001 — 보고 실패로 작업을 멈추지 않는다
            log("진행 보고 실패:", e)

    def stop(self) -> None:
        self._stop.set()
        self._t.join(timeout=5)


def upload(item: str, folder: Path, only: list[Path] | None = None) -> None:
    tar = WORK_DIR / f"result-{os.getpid()}.tar"
    with tarfile.open(tar, "w") as tf:
        if only is None:
            tf.add(folder, arcname=folder.name)
        else:
            for p in only:
                tf.add(p, arcname=f"{folder.name}/{p.relative_to(folder).as_posix()}")
    size = tar.stat().st_size
    log(f"결과 올리는 중 {size / 1e6:.0f}MB")
    try:
        with open(tar, "rb") as f:
            req = urllib.request.Request(
                f"{SERVER_URL}/api/worker/result?item={urllib.parse.quote(item)}", data=f, method="POST",
                headers={**HEADERS, "Content-Type": "application/x-tar", "Content-Length": str(size)})
            with urllib.request.urlopen(req, timeout=1800) as r:
                r.read()
    finally:
        tar.unlink(missing_ok=True)


def run_new(store: JobStore, spec: dict) -> None:
    j = spec["job"]
    item = spec["item"]
    job = Job(**{k: v for k, v in j.items() if k in Job.__dataclass_fields__})
    rep = Reporter(item, lambda: {"status": job.status, "stage": job.stage, "progress": job.progress})
    try:
        store._run(job)
        rep.stop()
        if rep.cancelled:
            log("서버에서 지워진 작업이라 버린다", item)
            return
        rep.send(status="encoding", stage="서버로 올리는 중", progress=0.99)
        upload(item, job.out_dir)
        log("완료", job.folder)
    except Exception as e:  # noqa: BLE001
        rep.stop()
        traceback.print_exc()
        rep.send(status="error", error=f"{type(e).__name__}: {e}")
    finally:
        if job.out_dir:
            shutil.rmtree(job.out_dir, ignore_errors=True)


def run_stems(store: JobStore, spec: dict) -> None:
    j, item = spec["job"], spec["item"]
    d = OUTPUT_DIR / j["folder"]
    shutil.rmtree(d, ignore_errors=True)
    job = Job(id=j["id"], url=j.get("url") or "", fmt=j["fmt"], folder=j["folder"], status="done",
              extra={"stems": spec["stems"], "status": "running", "progress": 0.0, "error": None})
    rep = Reporter(item, lambda: {"status": "running", "progress": (job.extra or {}).get("progress", 0)})
    try:
        for rel in spec["sources"]:  # 다시 분리할 원본 트랙을 받아 온다
            dst = d / rel
            dst.parent.mkdir(parents=True, exist_ok=True)
            req = urllib.request.Request(
                f"{SERVER_URL}/api/worker/files/{j['id']}/{urllib.parse.quote(rel)}", headers=HEADERS)
            with urllib.request.urlopen(req, timeout=600) as r, open(dst, "wb") as f:
                shutil.copyfileobj(r, f)
        before = {p for p in d.rglob("*") if p.is_file()}
        store._run_stems(job)
        rep.stop()
        ex = job.extra or {}
        if ex.get("status") != "done":
            raise RuntimeError(ex.get("error") or "스템 분리 실패")
        new = [p for p in d.rglob("*") if p.is_file() and p not in before]
        upload(item, d, only=new)
        log("스템 추가 완료", j["folder"], spec["stems"])
    except Exception as e:  # noqa: BLE001
        rep.stop()
        traceback.print_exc()
        rep.send(status="error", error=f"{type(e).__name__}: {e}")
    finally:
        shutil.rmtree(d, ignore_errors=True)


def main() -> None:
    if not SERVER_URL or not WORKER_TOKEN:
        raise SystemExit("SERVER_URL 과 WORKER_TOKEN 을 .env 에 넣어 주세요.")
    OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
    WORK_DIR.mkdir(parents=True, exist_ok=True)
    separator.get_loaded_model()
    log("모델 준비됨", separator.model_info(), "→", SERVER_URL)
    store = JobStore()
    wait = 5.0
    while True:
        try:
            status, spec = call("GET", "/api/worker/next", timeout=60)
            wait = 5.0
        except urllib.error.HTTPError as e:
            log("서버 거절:", e.code, e.read()[:200].decode("utf-8", "replace"))
            time.sleep(60 if e.code in (401, 403, 404) else wait)
            continue
        except Exception as e:  # noqa: BLE001 — 서버가 잠깐 안 보여도 계속 기다린다
            log("서버 연결 안 됨:", e)
            time.sleep(wait)
            wait = min(wait * 2, 120.0)
            continue
        if status == 204 or not spec:
            continue
        log("받음", spec["kind"], spec["item"])
        (run_stems if spec["kind"] == "stems" else run_new)(store, spec)


if __name__ == "__main__":
    main()
