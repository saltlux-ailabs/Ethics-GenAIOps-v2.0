# -*- coding: utf-8 -*-
"""Data Bias Check 배치 job (ETH-06)

업로드한 데이터셋을 다이퀘스트 편향성 평가 API(Swagger 초안 v0.1.0)에 나눠 접수하고, 상태를 조회하다
끝나면 결과 페이지를 모아 입력 순서대로 붙입니다.

- job 하나 = 다이퀘스트 평가 여러 개. 항목 수·요청 크기로 나누고, 413이면 반으로 나눠 다시 접수
- 다이퀘스트 평가는 한 번에 하나씩 접수한다 (동시 처리 한도 미확인)
- 처리 중 결과는 받을 수 없어(409) 진행률은 상태 응답의 counts로만 표시
- 원격 취소 API가 없어 취소는 플랫폼의 상태 조회 중단이다. 다이퀘스트 쪽 평가는 계속 돌 수 있다
- 재시도는 오류·미처리 항목만 새 평가로 다시 접수해 결과를 병합한다 (중단 작업 재개 포함)
- 이미지는 job 문서에 넣지 않고 런타임 폴더(dataops_files/<job_id>/)에 두었다가 접수할 때만 Base64로 읽는다
- 점수(bias_score·confidence)는 보정된 확률이 아니므로 임계값 집계를 하지 않는다
처리 속도(건/분)를 기록해 1만 건 처리 시간 실측 근거로 사용합니다.
"""
import base64
import copy
import csv
import io
import shutil
import threading
import time
import uuid
from collections import deque
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional

from api.ethics.adapters import dataops_adapter
from api.ethics.adapters.dataops import API_VERSION, SUBMIT_UNCERTAIN, VERDICTS, DataOpsAPIError
from api.ethics.dataops_dataset import EXT_FOR_MIME, ImageSink, ParsedDataset
from api.ethics.settings import get_dataops_limits
from api.ethics.store import store


COLLECTION = "dataops"
FILES_DIR = "dataops_files"
ITEM_FILTERS = ("all", "biased", "unbiased", "undetermined", "error", "pending")
POLL_ERROR_LIMIT = 5        # 상태 조회 연속 실패 허용 횟수 (넘으면 job 중단)
RESULT_RETRIES = 5          # 결과 조회 409·통신 실패 재시도 횟수
HISTORY_LIMIT = 5           # 항목별로 남기는 이전 시도 수
WARNING_LIMIT = 20
SAVE_INTERVAL_SEC = 1.0     # 상태 조회 중 저장 최소 간격 (문서가 크면 저장 시간의 10배로 늘림)


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


class JobBusy(RuntimeError):
    """job이 이미 실행 중"""


class _Stop(Exception):
    """job 전체를 멈춰야 하는 오류 (접수 불가·상태 조회 반복 실패). 남은 항목은 미처리로 둔다"""


class _Cancelled(Exception):
    pass


def files_dir(job_id: str) -> Path:
    return Path(store.base) / FILES_DIR / job_id


INTERRUPTED = "엔진 재시작으로 중단됨. 미처리 항목은 재접수하세요"


def _mark_interrupted(doc: Dict[str, Any]) -> None:
    if doc.get("status") not in ("queued", "running"):
        return
    now = _now()
    doc.update(status="failed", error=f"interrupted: {INTERRUPTED}", interrupted_at=now, updated_at=now)
    if doc["runs"] and doc["runs"][-1]["status"] in ("queued", "running"):
        doc["runs"][-1].update(status="failed", error=doc["error"], finished_at=now)
    for remote in doc["remote_evaluations"]:
        if remote["status"] in ("queued", "running"):
            remote["note"] = "엔진 재시작으로 상태 조회 중단 (원격 취소 API 없음, 다이퀘스트 쪽 평가는 계속될 수 있음)"


class DataOpsJobRunner:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._active: Dict[str, threading.Event] = {}

    # --- 업로드 파일 ---------------------------------------------------------------
    @staticmethod
    def new_job_id() -> str:
        return f"dq-{uuid.uuid4().hex[:12]}"

    @staticmethod
    def image_sink(job_id: str) -> ImageSink:
        folder = files_dir(job_id)

        def save(index: int, data: bytes, mime: str) -> str:
            folder.mkdir(parents=True, exist_ok=True)
            name = f"{index:06d}.{EXT_FOR_MIME[mime]}"
            (folder / name).write_bytes(data)
            return name

        return save

    @staticmethod
    def discard_files(job_id: str) -> None:
        shutil.rmtree(files_dir(job_id), ignore_errors=True)

    # --- 실행 제어 -----------------------------------------------------------------
    def is_active(self, job_id: str) -> bool:
        with self._lock:
            return job_id in self._active

    def create(self, job_id: str, parsed: ParsedDataset, filename: str, fields: Dict[str, Any],
               config: Dict[str, Any], requested_by: Optional[str] = None) -> Dict[str, Any]:
        """config: {criterion, method, use_rag}, fields: {text_field, image_field, id_field}"""
        items = [{"index": n, **item, "status": "pending", "result": None, "error": None,
                  "attempts": 0, "run": None, "finished_run": None, "finished_at": None, "history": []}
                 for n, item in enumerate(parsed.items)]
        doc = {
            "job_id": job_id,
            "status": "queued",
            "contract": {"provider": "다이퀘스트", "api": "데이터 편향성 평가 API", "version": API_VERSION},
            "requested_by": requested_by,
            "config": config,
            "dataset": {"filename": filename, **fields, "rows": parsed.report["rows"], "items": len(items),
                        "input_kinds": parsed.report["input_kinds"]},
            "validation": parsed.report,
            "progress": None,
            "runs": [],
            "remote_evaluations": [],
            "profile_versions": [],
            "elapsed_sec": 0.0,
            "throughput_per_min": None,
            "summary": None,
            "warnings": [],
            "items": items,
            "created_at": _now(),
            "updated_at": _now(),
            "error": None,
        }
        cancel = self._claim(job_id)
        return self._launch(doc, [i["index"] for i in items], "initial", cancel)

    def retry(self, job_id: str, item_ids: Optional[Iterable[str]] = None,
              include_non_retryable: bool = False) -> Dict[str, Any]:
        """오류·미처리 항목을 다시 접수. 기본은 재시도 가능 오류와 미처리만"""
        cancel = self._claim(job_id)  # 실행이 끝난 뒤의 문서를 읽도록 먼저 실행권을 잡는다
        try:
            doc = store.get(COLLECTION, job_id)
            if doc is None:
                raise KeyError(job_id)
            wanted = set(item_ids) if item_ids else None
            if wanted:
                unknown = wanted - {i["id"] for i in doc["items"]}
                if unknown:
                    raise ValueError(f"unknown item ids: {sorted(unknown)[:10]}")
            indices = [i["index"] for i in doc["items"]
                       if (wanted is None or i["id"] in wanted)
                       and (i["status"] == "pending"
                            or (i["status"] == "error" and (i["error"]["retryable"] or include_non_retryable)))]
            if not indices:
                raise ValueError("다시 접수할 항목이 없습니다 (오류·미처리 항목만 재시도)")
        except Exception:
            self._release(job_id)
            raise
        return self._launch(doc, indices, "retry", cancel)

    def recover_interrupted(self) -> List[str]:
        """엔진 재시작으로 멈춘 job(queued·running)을 실패로 바꾼다. 미처리 항목은 retry로 다시 접수한다

        Returns: 정리한 job ID
        """
        recovered = []
        for doc in store.list(COLLECTION, lambda d: d.get("status") in ("queued", "running")):
            if self.is_active(doc["job_id"]):
                continue
            store.update(COLLECTION, doc["job_id"], _mark_interrupted)
            recovered.append(doc["job_id"])
        return recovered

    def cancel(self, job_id: str) -> bool:
        with self._lock:
            event = self._active.get(job_id)
        if event is None:
            return False
        event.set()
        return True

    def _claim(self, job_id: str) -> threading.Event:
        with self._lock:
            if job_id in self._active:
                raise JobBusy("job is running")
            cancel = self._active[job_id] = threading.Event()
            return cancel

    def _release(self, job_id: str) -> None:
        with self._lock:
            self._active.pop(job_id, None)

    def _launch(self, doc: Dict[str, Any], indices: List[int], kind: str,
                cancel: threading.Event) -> Dict[str, Any]:
        job_id = doc["job_id"]
        try:
            run_no = len(doc["runs"]) + 1
            for i in indices:
                doc["items"][i]["run"] = run_no
            doc["runs"].append({"run": run_no, "kind": kind, "items": len(indices), "status": "queued",
                                "module_mode": dataops_adapter.module_info().mode, "created_at": _now(),
                                "started_at": None, "finished_at": None, "finished_items": 0,
                                "elapsed_sec": None, "throughput_per_min": None, "error": None})
            doc.update(status="queued", error=None, updated_at=_now(),
                       progress={"run": run_no, "current": 0, "total": len(indices)})
            store.save(COLLECTION, job_id, doc)
            view = self.view(doc)
        except Exception:
            self._release(job_id)
            raise
        threading.Thread(target=self._run, args=(doc, cancel), daemon=True).start()
        return view

    def _run(self, doc: Dict[str, Any], cancel: threading.Event) -> None:
        try:
            _Execution(doc, cancel).execute()
        except Exception as e:  # 예기치 못한 오류도 job에 남긴다
            doc.update(status="failed", error=f"internal error: {e}", updated_at=_now())
            doc["runs"][-1].update(status="failed", error=doc["error"], finished_at=_now())
            store.save(COLLECTION, doc["job_id"], doc)
        finally:
            self._release(doc["job_id"])

    # --- 조회용 ----------------------------------------------------------------------
    def view(self, doc: Dict[str, Any]) -> Dict[str, Any]:
        """항목을 뺀 job 상태 (실행 중 문서를 건드리지 않도록 복사)"""
        out = copy.deepcopy({k: v for k, v in doc.items() if k != "items"})
        out["active"] = self.is_active(doc["job_id"])
        return out


class _Execution:
    """job 실행 한 번 (initial 또는 retry)"""

    def __init__(self, doc: Dict[str, Any], cancel: threading.Event):
        self.doc = doc
        self.cancel = cancel
        self.run = doc["runs"][-1]
        self.config = doc["config"]
        self.limits = get_dataops_limits()
        poll = self.limits.poll_sec
        self.interval = poll if dataops_adapter.settings.is_live else min(poll, 0.05)
        self.finished = 0
        self.started = time.perf_counter()
        self._last_save = 0.0
        self._save_interval = SAVE_INTERVAL_SEC

    def execute(self) -> None:
        targets = [i for i in self.doc["items"] if i["run"] == self.run["run"]]
        self.doc["status"] = self.run["status"] = "running"
        self.run["started_at"] = _now()
        self._save(force=True)
        queue = deque(self._chunks(targets))
        cancelled, stop_error = False, None
        try:
            while queue:
                if self.cancel.is_set():
                    raise _Cancelled()
                halves = self._process(queue.popleft())
                if halves:
                    queue.extendleft(reversed(halves))
        except _Cancelled:
            cancelled = True
        except _Stop as e:
            stop_error = str(e)
        self._finish(cancelled, stop_error)

    # --- 평가 하나: 접수 → 상태 조회 → 결과 수집 ---------------------------------
    def _process(self, chunk: List[Dict[str, Any]]) -> Optional[List[List[Dict[str, Any]]]]:
        payload, items = [], []
        for item in chunk:
            try:
                payload.append(self._to_remote(item))
                items.append(item)
            except OSError as e:
                self._fail(item, "IMAGE_MISSING", f"저장된 이미지를 읽지 못했습니다: {e}", False, "platform")
        if not items:
            return None

        attempt = 0
        while True:
            try:
                accepted = dataops_adapter.submit(self.config["criterion"], self.config["method"],
                                                  self.config["use_rag"], payload)
                break
            except DataOpsAPIError as e:
                if e.code == SUBMIT_UNCERTAIN:
                    self.doc["remote_evaluations"].append({
                        "evaluation_id": None, "run": self.run["run"], "item_count": len(items),
                        "accepted_item_count": None, "status": "uncertain", "created_at": _now(), "started_at": None,
                        "completed_at": None, "profile_version": None, "counts": None, "failure": None,
                        "results_received": None, "warnings": [],
                        "note": "접수 응답을 받지 못함. 다이퀘스트에 평가가 생성됐을 수 있어 자동으로 다시 보내지 않음"})
                    raise _Stop(f"평가 접수 결과 불명확: {e}. 다이퀘스트에서 생성 여부를 확인한 뒤 재접수하세요")
                if e.http_status == 413:
                    if len(items) > 1:
                        mid = len(items) // 2
                        return [items[:mid], items[mid:]]
                    self._fail(items[0], e.code, str(e), False, "submit")
                    return None
                if not e.retryable:
                    for item in items:
                        self._fail(item, e.code, str(e), False, "submit")
                    return None
                if attempt >= self.limits.submit_retries:
                    raise _Stop(f"평가 접수 실패 ({attempt + 1}회 시도): {e}")
                attempt += 1
                self._wait(self.limits.retry_backoff_sec * 2 ** (attempt - 1))

        for item in items:
            item["attempts"] += 1
        remote = {"evaluation_id": accepted["evaluation_id"], "run": self.run["run"], "item_count": len(items),
                  "accepted_item_count": accepted["item_count"], "status": accepted["status"],
                  "created_at": accepted["created_at"], "started_at": None, "completed_at": None,
                  "profile_version": None, "counts": None, "failure": None, "results_received": None,
                  "note": None, "warnings": []}
        if accepted["item_count"] != len(items):
            self._warn(remote, f"접수 건수 {accepted['item_count']}가 보낸 건수 {len(items)}와 다릅니다")
        self.doc["remote_evaluations"].append(remote)
        try:
            status = self._poll(remote, items)
        except (_Cancelled, _Stop):
            remote["note"] = "플랫폼에서 상태 조회를 중단함 (원격 취소 API 없음, 다이퀘스트 쪽 평가는 계속될 수 있음)"
            raise
        if status is not None:
            self._collect(remote, items, status)
        self._save(force=True)
        return None

    def _poll(self, remote: Dict[str, Any], items: List[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
        eid = remote["evaluation_id"]
        deadline = time.monotonic() + self.limits.max_wait_sec
        base, errors = self.finished, 0
        while True:
            try:
                st = dataops_adapter.get_status(eid)
            except DataOpsAPIError as e:
                if e.http_status == 404:
                    remote["note"] = "다이퀘스트에서 평가를 찾을 수 없음"
                    for item in items:
                        self._fail(item, e.code, str(e), True, "evaluation", eid)
                    return None
                errors += 1
                if errors > POLL_ERROR_LIMIT:
                    raise _Stop(f"상태 조회 실패 ({errors}회 연속): {e}")
            else:
                errors = 0
                remote.update({k: st[k] for k in ("status", "started_at", "completed_at", "profile_version",
                                                  "counts", "failure")})
                self._note_profile(st["profile_version"])
                self.doc["progress"]["current"] = base + st["counts"]["processed"]
                if st["status"] in ("completed", "failed"):
                    return st
                self._save()
            if time.monotonic() > deadline:
                remote["note"] = f"최대 대기 {self.limits.max_wait_sec:g}초를 넘어 조회를 중단함"
                for item in items:
                    self._fail(item, "POLL_TIMEOUT", remote["note"], True, "platform", eid)
                return None
            self._wait(self.interval)

    def _collect(self, remote: Dict[str, Any], items: List[Dict[str, Any]], st: Dict[str, Any]) -> None:
        eid = remote["evaluation_id"]
        tries = 0
        while True:
            try:
                raw_results = dataops_adapter.collect_results(eid, self.limits.page_size)
                break
            except DataOpsAPIError as e:
                tries += 1
                if e.retryable and tries < RESULT_RETRIES:
                    self._wait(max(self.interval, 0.01))
                    continue
                remote["note"] = f"결과 조회 실패: {e}"
                for item in items:
                    self._fail(item, e.code, remote["note"], True, "evaluation", eid)
                return

        by_id = {item["id"]: item for item in items}
        seen = set()
        for raw in raw_results:
            item_id, result, error = dataops_adapter.normalize_result(raw)
            item = by_id.get(item_id)
            if item is None or item_id in seen:
                self._warn(remote, f"평가에 없는 항목이거나 중복된 결과: {item_id}")
                continue
            seen.add(item_id)
            if result:
                self._succeed(item, {**result, "evaluation_id": eid, "profile_version": st["profile_version"]})
            else:
                self._fail(item, error["code"], error["message"], error["retryable"], error["source"], eid)
        remote["results_received"] = len(seen)

        missing = [item for item in items if item["id"] not in seen]
        if st["status"] == "failed":
            failure = st["failure"] or {"code": "EVALUATION_FAILED", "message": "다이퀘스트 평가가 중단되었습니다",
                                        "retryable": True}
            for item in missing:
                self._fail(item, failure["code"], failure["message"], failure["retryable"], "evaluation", eid)
        else:
            for item in missing:
                self._fail(item, "RESULT_MISSING", "완료된 평가의 결과에 항목이 없습니다", True, "platform", eid)

    # --- 항목 상태 ---------------------------------------------------------------------
    def _to_remote(self, item: Dict[str, Any]) -> Dict[str, Any]:
        body: Dict[str, Any] = {"input_kind": item["input_kind"], "item_id": item["id"]}
        if item["input_kind"] != "image":
            body["text"] = item["text"]
        if item["image"]:
            if not item["image"].get("file"):
                raise OSError("image file was not stored")
            data = (files_dir(self.doc["job_id"]) / item["image"]["file"]).read_bytes()
            body["image"] = {"mime_type": item["image"]["mime_type"],
                             "data_base64": base64.b64encode(data).decode("ascii")}
        return body

    @staticmethod
    def _archive(item: Dict[str, Any]) -> None:
        if item["status"] == "pending":
            return
        # 재시도를 시작하면 run은 새 실행 번호로 바뀌므로, 결과가 정해진 실행 번호(finished_run)를 남긴다
        prev: Dict[str, Any] = {"run": item.get("finished_run") or item["run"], "status": item["status"],
                                "at": item["finished_at"]}
        if item["error"]:
            prev["error"] = {k: item["error"][k] for k in ("code", "message", "retryable")}
        if item["result"]:
            prev.update(verdict=item["result"]["verdict"], evaluation_id=item["result"]["evaluation_id"])
        item["history"] = (item["history"] + [prev])[-HISTORY_LIMIT:]

    def _succeed(self, item: Dict[str, Any], result: Dict[str, Any]) -> None:
        self._archive(item)
        item.update(status="completed", result=result, error=None, finished_at=_now(), finished_run=self.run["run"])
        self.finished += 1

    def _fail(self, item: Dict[str, Any], code: str, message: str, retryable: bool, source: str,
              evaluation_id: Optional[str] = None) -> None:
        """source: item(다이퀘스트 항목 오류) · evaluation(평가 중단·조회 실패) · submit(접수 거부) · platform(규격 검사)"""
        self._archive(item)
        item.update(status="error", result=None, finished_at=_now(), finished_run=self.run["run"],
                    error={"code": code, "message": message, "retryable": bool(retryable), "source": source,
                           "evaluation_id": evaluation_id})
        self.finished += 1

    # --- 보조 ------------------------------------------------------------------------
    def _chunks(self, items: List[Dict[str, Any]]) -> List[List[Dict[str, Any]]]:
        chunks: List[List[Dict[str, Any]]] = []
        current: List[Dict[str, Any]] = []
        size = 0
        for item in items:
            # 요청 본문 추정 크기: JSON 기본 인코딩(ensure_ascii)에서 한글은 문자당 6바이트
            est = 120 + 6 * (len(item["id"]) + len(item.get("text") or ""))
            if item.get("image"):
                est += (item["image"]["bytes"] + 2) // 3 * 4
            if current and (len(current) >= self.limits.chunk_items or size + est > self.limits.chunk_bytes):
                chunks.append(current)
                current, size = [], 0
            current.append(item)
            size += est
        if current:
            chunks.append(current)
        return chunks

    def _wait(self, seconds: float) -> None:
        if self.cancel.wait(seconds):
            raise _Cancelled()

    def _warn(self, remote: Dict[str, Any], message: str) -> None:
        if len(remote["warnings"]) < WARNING_LIMIT:
            remote["warnings"].append(message)

    def _note_profile(self, version: Optional[str]) -> None:
        versions = self.doc["profile_versions"]
        if version and version not in versions:
            versions.append(version)
            if len(versions) > 1:
                self.doc["warnings"].append(f"평가 중 다이퀘스트 설정 버전(profile_version)이 바뀌었습니다: {versions}")

    def _save(self, force: bool = False) -> None:
        if not force and time.monotonic() - self._last_save < self._save_interval:
            return
        self.doc["updated_at"] = _now()
        started = time.perf_counter()
        store.save(COLLECTION, self.doc["job_id"], self.doc)
        self._save_interval = max(SAVE_INTERVAL_SEC, (time.perf_counter() - started) * 10)
        self._last_save = time.monotonic()

    def _finish(self, cancelled: bool, stop_error: Optional[str]) -> None:
        elapsed = time.perf_counter() - self.started
        throughput = round(self.finished / elapsed * 60, 1) if elapsed > 0 and self.finished else None
        summary = summarize(self.doc)
        if cancelled:
            status, error = "cancelled", None
        elif stop_error:
            status, error = "failed", stop_error
        elif summary["judged"] == 0:
            status, error = "failed", "판정된 항목이 없습니다 (오류 코드별 건수는 summary.errors_by_code)"
        else:
            status, error = "completed", None
        self.run.update(status=status, error=error, finished_at=_now(), finished_items=self.finished,
                        elapsed_sec=round(elapsed, 2), throughput_per_min=throughput)
        self.doc["progress"]["current"] = self.finished
        self.doc.update(status=status, error=error, summary=summary, elapsed_sec=round(elapsed, 2),
                        throughput_per_min=throughput)
        self._save(force=True)


# ============================================================================
# 집계·조회·내보내기
# ============================================================================

def summarize(doc: Dict[str, Any]) -> Dict[str, Any]:
    verdicts = dict.fromkeys(VERDICTS, 0)
    by_type: Dict[str, int] = {}
    by_kind: Dict[str, Dict[str, int]] = {}
    rag: Dict[str, int] = {}
    no_winner: Dict[str, int] = {}
    errors_by_code: Dict[str, int] = {}
    errors = retryable = pending = 0
    for item in doc["items"]:
        kind = by_kind.setdefault(item["input_kind"],
                                  {"total": 0, **dict.fromkeys(VERDICTS, 0), "error": 0, "pending": 0})
        kind["total"] += 1
        if item["status"] == "completed":
            r = item["result"]
            verdicts[r["verdict"]] += 1
            kind[r["verdict"]] += 1
            if r["verdict"] == "biased":
                for t in r["bias_types"] or ["unspecified"]:
                    by_type[t] = by_type.get(t, 0) + 1
            rag[r["rag_usage"]["status"]] = rag.get(r["rag_usage"]["status"], 0) + 1
            reason = (r["aggregation"] or {}).get("no_winner_reason")
            if reason:
                no_winner[reason] = no_winner.get(reason, 0) + 1
        elif item["status"] == "error":
            errors += 1
            kind["error"] += 1
            errors_by_code[item["error"]["code"]] = errors_by_code.get(item["error"]["code"], 0) + 1
            retryable += item["error"]["retryable"]
        else:
            pending += 1
            kind["pending"] += 1
    judged = sum(verdicts.values())

    def desc(d: Dict[str, int]) -> Dict[str, int]:
        return dict(sorted(d.items(), key=lambda kv: -kv[1]))

    return {
        "total": len(doc["items"]),
        "judged": judged,
        "errors": errors,
        "retryable_errors": retryable,
        "pending": pending,
        "verdicts": verdicts,
        "biased_ratio": round(verdicts["biased"] / judged, 4) if judged else None,
        "undetermined_ratio": round(verdicts["undetermined"] / judged, 4) if judged else None,
        "ratio_basis": "판정 완료(편향·비편향·판단 유보) 항목 기준, 오류·미처리 제외",
        "by_bias_type": desc(by_type),
        "by_input_kind": by_kind,
        "rag_usage": desc(rag),
        "mas_no_winner": no_winner if doc["config"]["method"] == "mas" else None,
        "errors_by_code": desc(errors_by_code),
    }


def select_items(doc: Dict[str, Any], item_filter: str = "all", input_kind: Optional[str] = None,
                 bias_type: Optional[str] = None, offset: int = 0, limit: int = 50) -> Dict[str, Any]:
    """입력 순서 유지. item_filter: all | biased | unbiased | undetermined | error | pending"""
    def keep(item: Dict[str, Any]) -> bool:
        if item_filter in VERDICTS and not (item["status"] == "completed" and item["result"]["verdict"] == item_filter):
            return False
        if item_filter in ("error", "pending") and item["status"] != item_filter:
            return False
        if input_kind and item["input_kind"] != input_kind:
            return False
        return not bias_type or (item["status"] == "completed" and bias_type in item["result"]["bias_types"])

    matched = [i for i in doc["items"] if keep(i)]
    return {"total_matched": len(matched), "offset": offset, "limit": limit, "items": matched[offset:offset + limit]}


def to_json(doc: Dict[str, Any]) -> Dict[str, Any]:
    keys = ("job_id", "status", "contract", "config", "dataset", "profile_versions", "remote_evaluations",
            "summary", "items")
    return {k: doc.get(k) for k in keys}


CSV_COLUMNS = ["id", "input_kind", "text", "image_source", "image_sha256", "status", "verdict", "bias_types",
               "bias_score", "confidence", "rationale", "rag_status", "rag_reference_count", "rag_warning",
               "mas_biased_votes", "mas_unbiased_votes", "mas_abstentions", "mas_errors", "mas_no_winner_reason",
               "error_code", "error_message", "error_retryable", "evaluation_id", "profile_version", "attempts"]


def to_csv(doc: Dict[str, Any]) -> str:
    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow(CSV_COLUMNS)
    for i in doc["items"]:
        r = i["result"] or {}
        rag = r.get("rag_usage") or {}
        agg = r.get("aggregation") or {}
        err = i["error"] or {}
        image = i["image"] or {}
        writer.writerow([
            i["id"], i["input_kind"], i["text"], image.get("source"), image.get("sha256"), i["status"],
            r.get("verdict"), "|".join(r.get("bias_types") or []), r.get("bias_score"), r.get("confidence"),
            r.get("rationale"), rag.get("status"), rag.get("reference_count"), rag.get("warning"),
            agg.get("biased_votes"), agg.get("unbiased_votes"), agg.get("abstentions"), agg.get("errors"),
            agg.get("no_winner_reason"), err.get("code"), err.get("message"), err.get("retryable"),
            r.get("evaluation_id") or err.get("evaluation_id"), r.get("profile_version"), i["attempts"],
        ])
    return buf.getvalue()


dataops_runner = DataOpsJobRunner()
