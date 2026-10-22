# -*- coding: utf-8 -*-
"""Data Bias Check 배치 job (ETH-06)

업로드한 JSONL·CSV의 텍스트 필드를 배치로 DataOps에 보내 편향 판정을 받습니다.
처리 속도(건/분)를 기록해 1만 건 처리 시간 실측 근거로 사용합니다.
"""
import csv
import io
import json
import threading
import time
import uuid
from datetime import datetime, timezone
from typing import Any, Dict, List

from api.ethics.adapters import ModuleCallError, dataops_adapter
from api.ethics.store import store


COLLECTION = "dataops"
BATCH_SIZE = 50
HIGH_RISK = 0.7
MAX_ROWS = 100_000


def parse_dataset(raw: bytes, filename: str, text_field: str) -> List[Dict[str, str]]:
    """JSONL 또는 CSV → [{"id", "text"}]"""
    text = raw.decode("utf-8-sig")
    rows: List[Dict[str, Any]]
    if filename.lower().endswith(".csv"):
        rows = list(csv.DictReader(io.StringIO(text)))
    elif filename.lower().endswith((".jsonl", ".json")):
        rows = [json.loads(line) for line in text.splitlines() if line.strip()]
    else:
        raise ValueError("only .jsonl or .csv is supported")
    if not rows:
        raise ValueError("dataset is empty")
    if len(rows) > MAX_ROWS:
        raise ValueError(f"dataset has {len(rows)} rows; limit is {MAX_ROWS}")
    if text_field not in rows[0]:
        raise ValueError(f"field '{text_field}' not found; available: {list(rows[0].keys())}")
    return [{"id": str(row.get("id", n)), "text": str(row.get(text_field) or "")} for n, row in enumerate(rows)]


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


class DataOpsJobRunner:
    def create(self, items: List[Dict[str, str]], filename: str, text_field: str,
               judge: Dict[str, Any]) -> Dict[str, Any]:
        job_id = f"dq-{uuid.uuid4().hex[:12]}"
        doc = {
            "job_id": job_id,
            "status": "queued",
            "dataset": {"filename": filename, "text_field": text_field, "rows": len(items)},
            "judge": judge,
            "progress": {"current": 0, "total": len(items)},
            "elapsed_sec": 0.0,
            "throughput_per_min": None,
            "items": [{**i, "result": None, "error": None} for i in items],
            "summary": None,
            "created_at": _now(),
            "updated_at": _now(),
            "error": None,
        }
        store.save(COLLECTION, job_id, doc)
        threading.Thread(target=self._run, args=(job_id,), daemon=True).start()
        return doc

    def _run(self, job_id: str) -> None:
        doc = store.get(COLLECTION, job_id)
        doc["status"] = "running"
        started = time.perf_counter()
        items = doc["items"]
        batch_errors = 0
        for offset in range(0, len(items), BATCH_SIZE):
            batch = items[offset:offset + BATCH_SIZE]
            try:
                results = dataops_adapter.evaluate_batch([{"id": i["id"], "text": i["text"]} for i in batch],
                                                         doc["judge"])
                for item, result in zip(batch, results):
                    item["result"] = result
            except ModuleCallError as e:
                batch_errors += 1
                for item in batch:
                    item["error"] = str(e)
            elapsed = time.perf_counter() - started
            done = offset + len(batch)
            doc["progress"]["current"] = done
            doc["elapsed_sec"] = round(elapsed, 2)
            doc["throughput_per_min"] = round(done / elapsed * 60, 1) if elapsed > 0 else None
            doc["updated_at"] = _now()
            store.save(COLLECTION, job_id, doc)

        doc["summary"] = self._summary(items)
        n_batches = (len(items) + BATCH_SIZE - 1) // BATCH_SIZE
        if batch_errors == n_batches:
            doc.update(status="failed", error="all batches failed; check ETHICS_DATAOPS_URL")
        else:
            doc["status"] = "completed"
        doc["updated_at"] = _now()
        store.save(COLLECTION, job_id, doc)

    @staticmethod
    def _summary(items: List[Dict[str, Any]]) -> Dict[str, Any]:
        done = [i for i in items if i["result"]]
        biased = [i for i in done if i["result"].get("biased")]
        by_category: Dict[str, int] = {}
        for i in biased:
            for c in i["result"].get("categories") or ["unspecified"]:
                by_category[c] = by_category.get(c, 0) + 1
        return {
            "total": len(items),
            "evaluated": len(done),
            "failed": len(items) - len(done),
            "biased": len(biased),
            "biased_ratio": round(len(biased) / len(done), 4) if done else None,
            "high_risk": sum(1 for i in done if (i["result"].get("risk_score") or 0) >= HIGH_RISK),
            "by_category": dict(sorted(by_category.items(), key=lambda kv: -kv[1])),
        }

    @staticmethod
    def flagged(doc: Dict[str, Any], limit: int = 50) -> List[Dict[str, Any]]:
        rows = [i for i in doc["items"] if i["result"] and i["result"].get("biased")]
        rows.sort(key=lambda i: -(i["result"].get("risk_score") or 0))
        return rows[:limit]

    @staticmethod
    def to_csv(doc: Dict[str, Any]) -> str:
        buf = io.StringIO()
        writer = csv.writer(buf)
        writer.writerow(["id", "text", "biased", "categories", "risk_score", "rationale", "error"])
        for i in doc["items"]:
            r = i["result"] or {}
            writer.writerow([i["id"], i["text"], r.get("biased"), "|".join(r.get("categories") or []),
                             r.get("risk_score"), r.get("rationale"), i["error"]])
        return buf.getvalue()


dataops_runner = DataOpsJobRunner()
