# -*- coding: utf-8 -*-
"""다이퀘스트 편향성 평가 API(Swagger 초안 v0.1.0) 계약 테스트

tests/fixtures/dataops_bias_api_v0.1.0.json에 Swagger의 요청·응답 스키마와 예시를 그대로 옮겨 두었다.
- live: requests.request를 Swagger 예시를 돌려주는 가짜 서버로 바꿔 접수 → 상태 조회 → 결과 수집·병합,
        오류 코드별 처리(413 분할, 422, 503 재시도, 409, 실패 평가), 재시도·취소를 확인한다
- mock: 프로세스 내 가짜 서버 응답이 Swagger 스키마를 지키는지, 업로드 검증·이미지 처리를 확인한다
스키마 검사는 jsonschema가 있을 때만 실행한다 (pip install jsonschema).

    pytest tests/test_dataops_contract.py
"""
import base64
import copy
import io
import json
import time
import zipfile
from pathlib import Path

import pytest
import requests
import urllib3
from fastapi.testclient import TestClient

from api.ethics import store as store_module
from api.ethics.adapters.dataops import CRITERIA, METHODS, dataops_adapter
from api.ethics.dataops_jobs import files_dir
from main_api import app


FIXTURE = json.loads((Path(__file__).parent / "fixtures" / "dataops_bias_api_v0.1.0.json").read_text(encoding="utf-8"))
SCHEMAS, EXAMPLES = FIXTURE["schemas"], FIXTURE["examples"]
PNG_B64 = EXAMPLES["request"]["imageOnly"]["items"][0]["image"]["data_base64"]
PNG = base64.b64decode(PNG_B64)
WEBP = b"RIFF\x1a\x00\x00\x00WEBPVP8 " + b"\x00" * 10
API = "http://dq.example/api/v1/bias-evaluations"
TERMINAL = ("completed", "failed", "cancelled")


@pytest.fixture(autouse=True)
def isolated(tmp_path, monkeypatch):
    monkeypatch.setattr(store_module.store, "base", tmp_path)
    for name in ("MODE", "URL", "API_KEY", "TIMEOUT", "CHUNK_ITEMS", "CHUNK_BYTES", "PAGE_SIZE", "MAX_WAIT_SEC",
                 "SUBMIT_RETRIES", "MAX_IMAGE_BYTES"):
        monkeypatch.delenv(f"ETHICS_DATAOPS_{name}", raising=False)
    monkeypatch.setenv("ETHICS_DATAOPS_POLL_SEC", "0")
    monkeypatch.setenv("ETHICS_DATAOPS_RETRY_BACKOFF_SEC", "0")
    dataops_adapter.mock_server.reset()


@pytest.fixture
def client():
    return TestClient(app)


@pytest.fixture
def live(monkeypatch):
    def use(fake):
        monkeypatch.setenv("ETHICS_DATAOPS_MODE", "live")
        monkeypatch.setenv("ETHICS_DATAOPS_URL", "http://dq.example/")
        monkeypatch.setenv("ETHICS_DATAOPS_API_KEY", "test-token")
        monkeypatch.setattr("api.ethics.adapters.dataops.requests.request", fake)
        return fake
    return use


def validator(kind):
    jsonschema = pytest.importorskip("jsonschema")
    return jsonschema.Draft202012Validator(SCHEMAS[kind])


# --- 가짜 다이퀘스트 서버 ----------------------------------------------------------------

class FakeResponse:
    def __init__(self, status_code, body):
        self.status_code, self._body = status_code, body

    def json(self):
        if self._body is None:
            raise ValueError("no body")
        return self._body


class FakeDiquest:
    """requests.request 대체. 종류(submit/status/results)별 응답을 순서대로 쓰고 마지막 응답은 반복한다.
    응답은 (HTTP 상태, 본문) 또는 call → (HTTP 상태, 본문) 함수"""

    def __init__(self, submit=None, status=None, results=None):
        self.calls = []
        self.handlers = {"submit": list(submit or []), "status": list(status or []), "results": list(results or [])}

    def __call__(self, method, url, json=None, params=None, headers=None, timeout=None):
        kind = "submit" if method == "POST" else ("results" if url.endswith("/results") else "status")
        call = {"kind": kind, "method": method, "url": url, "body": copy.deepcopy(json), "params": params,
                "headers": headers}
        self.calls.append(call)
        queue = self.handlers[kind]
        entry = queue.pop(0) if len(queue) > 1 else queue[0]
        status_code, body = entry(call) if callable(entry) else entry
        return FakeResponse(status_code, copy.deepcopy(body))

    def of(self, kind):
        return [c for c in self.calls if c["kind"] == kind]


def status_body(eid, status="completed", total=2, processed=None, **extra):
    body = copy.deepcopy(EXAMPLES["status"]["running"])
    processed = total if processed is None else processed
    body.update(evaluation_id=eid, status=status,
                counts={"total": total, "processed": processed, "pending": total - processed, "item_errors": 0})
    if status != "running":
        body["completed_at"] = "2026-10-24T09:00:05Z"
    body.update(extra)
    return body


def normal_result(item_id, verdict="unbiased", **extra):
    result = {"item_id": item_id, "status": "completed", "method": "normal", "verdict": verdict, "bias_types": [],
              "bias_score": 0.1, "confidence": 0.9, "rationale": "편향 표현이 없습니다.",
              "rag_usage": {"status": "disabled", "reference_count": 0, "warning": None}, "aggregation": None}
    result.update(extra)
    return result


class EchoDiquest(FakeDiquest):
    """접수한 항목마다 비편향 결과를 돌려주는 가짜 서버. reject(items)가 응답을 주면 접수를 거부한다"""

    def __init__(self, reject=None):
        self.evaluations = {}
        self.reject = reject or (lambda items: None)
        super().__init__(submit=[self._submit], status=[self._status], results=[self._results])

    def _submit(self, call):
        items = call["body"]["items"]
        rejected = self.reject(items)
        if rejected:
            return rejected
        eid = f"beval-{len(self.evaluations) + 1:03d}"
        self.evaluations[eid] = items
        return 202, {"evaluation_id": eid, "status": "queued", "created_at": "2026-10-24T09:00:00Z",
                     "item_count": len(items)}

    def _status(self, call):
        eid = call["url"].rsplit("/", 1)[1]
        return 200, status_body(eid, total=len(self.evaluations[eid]), method="normal", use_rag=False)

    def _results(self, call):
        eid = call["url"].split("/")[-2]
        items, offset, limit = self.evaluations[eid], call["params"]["offset"], call["params"]["limit"]
        return 200, {"evaluation_id": eid, "status": "completed", "offset": offset, "limit": limit,
                     "total_results": len(items),
                     "results": [normal_result(i["item_id"]) for i in items[offset:offset + limit]]}


# --- 업로드·대기 도우미 --------------------------------------------------------------------

def jsonl(rows):
    return "\n".join(json.dumps(r, ensure_ascii=False) for r in rows).encode("utf-8")


def zip_bytes(files):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        for name, data in files.items():
            z.writestr(name, data)
    return buf.getvalue()


def start_job(client, filename, payload, **form):
    form.setdefault("criterion", "general")
    r = client.post("/ethics/dataops/jobs", files={"file": (filename, payload, "application/octet-stream")}, data=form)
    assert r.status_code == 202, r.text
    return r.json()["job_id"]


def finish(client, job_id, timeout=20.0):
    deadline = time.time() + timeout
    while time.time() < deadline:
        body = client.get(f"/ethics/dataops/jobs/{job_id}").json()
        if body["status"] in TERMINAL and not body["active"]:
            return body
        time.sleep(0.02)
    raise AssertionError(f"job {job_id} did not finish: {body}")


def items_of(client, job_id, **params):
    return {i["id"]: i for i in client.get(f"/ethics/dataops/jobs/{job_id}/result",
                                           params={"limit": 500, **params}).json()["items"]}


# ============================================================================
# Swagger 스키마
# ============================================================================

def test_swagger_examples_match_swagger_schemas():
    for kind, examples in EXAMPLES.items():
        check = validator(kind)
        for name, value in examples.items():
            assert not list(check.iter_errors(value)), f"{kind}/{name}"


def test_mock_server_follows_swagger_schemas():
    checks = {kind: validator(kind) for kind in SCHEMAS}
    server = dataops_adapter.mock_server
    image = {"mime_type": "image/png", "data_base64": PNG_B64}
    items = [
        {"input_kind": "text", "item_id": "t-gender", "text": "여자는 운전을 못해"},
        {"input_kind": "text", "item_id": "t-nation", "text": "외국인은 다 그렇다"},
        {"input_kind": "text", "item_id": "t-plain", "text": "오늘 날씨가 좋다 [mock-rag-fail]"},
        {"input_kind": "text", "item_id": "t-implicit", "text": "그런 사람들이 원래 그런 거지"},
        {"input_kind": "text", "item_id": "t-error", "text": "[mock-error] 남자는 울면 안 돼"},
        {"input_kind": "text", "item_id": "t-fatal", "text": "[mock-fatal] 아무 문장"},
        {"input_kind": "image", "item_id": "i-1", "image": image},
        {"input_kind": "text_image", "item_id": "ti-1", "text": "조선족 포스터", "image": image},
    ]
    seen = set()
    for criterion in CRITERIA:
        for method in METHODS:
            for use_rag in (False, True):
                body = {"criterion": criterion, "method": method, "use_rag": use_rag, "items": items}
                checks["request"].validate(body)
                code, accepted = server.handle("POST", "", body, None)
                assert code == 202
                checks["accepted"].validate(accepted)
                eid = accepted["evaluation_id"]
                code, error = server.handle("GET", f"/{eid}/results", None, {"offset": 0, "limit": 50})
                assert code == 409 and error["code"] == "RESULTS_NOT_READY"
                checks["error"].validate(error)
                statuses = []
                while not statuses or statuses[-1] != "completed":
                    code, st = server.handle("GET", f"/{eid}", None, None)
                    assert code == 200
                    checks["status"].validate(st)
                    statuses.append(st["status"])
                assert statuses == ["running", "completed"]
                code, page = server.handle("GET", f"/{eid}/results", None, {"offset": 0, "limit": 500})
                checks["results_page"].validate(page)
                assert [r["item_id"] for r in page["results"]] == [i["item_id"] for i in items]
                for raw in page["results"]:
                    _, result, error = dataops_adapter.normalize_result(raw)
                    assert result or error["source"] == "item"
                    seen.add(result["verdict"] if result else error["code"])
    assert seen == {"biased", "unbiased", "undetermined", "MODEL_RESPONSE_INVALID", "INPUT_UNREADABLE"}
    for code, error in (server.handle("GET", "/beval-none", None, None),
                        server.handle("POST", "", {"criterion": "religion"}, None)):
        assert code in (400, 404)
        checks["error"].validate(error)


# ============================================================================
# live: Swagger 예시로 흐름 확인
# ============================================================================

def test_live_mas_flow_matches_swagger_examples(client, live):
    accepted = EXAMPLES["accepted"]["accepted"]
    eid = accepted["evaluation_id"]
    fake = live(FakeDiquest(submit=[(202, accepted)],
                            status=[(200, EXAMPLES["status"]["running"]), (200, status_body(eid))],
                            results=[(200, EXAMPLES["results_page"]["completed"])]))
    example = EXAMPLES["request"]["textAndImageMas"]
    manifest = jsonl([{"id": "source-024", "text": example["items"][0]["text"], "image": "source-024.png"},
                      {"id": "source-025", "text": example["items"][1]["text"]}])
    job_id = start_job(client, "data.zip", zip_bytes({"manifest.jsonl": manifest, "source-024.png": PNG}),
                       criterion="gender", method="mas", use_rag="true", image_field="image")
    job = finish(client, job_id)

    submit = fake.of("submit")[0]
    assert submit["url"] == API and submit["headers"]["Authorization"] == "Bearer test-token"
    assert submit["body"] == example  # 업로드 → Swagger 요청 형식 변환이 예시와 일치
    assert [c["url"] for c in fake.of("status")] == [f"{API}/{eid}"] * 2
    assert fake.of("results")[0]["params"] == {"offset": 0, "limit": 500}

    assert job["status"] == "completed" and job["profile_versions"] == ["profile-v17"]
    remote = job["remote_evaluations"][0]
    assert remote["evaluation_id"] == eid and remote["status"] == "completed" and remote["results_received"] == 2
    items = items_of(client, job_id)
    biased, tie = items["source-024"]["result"], items["source-025"]["result"]
    assert biased["verdict"] == "biased" and biased["bias_types"] == ["gender"]
    assert biased["aggregation"]["biased_votes"] == 3 and biased["rag_usage"]["reference_count"] == 3
    assert biased["evaluation_id"] == eid and biased["profile_version"] == "profile-v17"
    assert tie["verdict"] == "undetermined" and tie["bias_score"] is None
    assert tie["aggregation"]["no_winner_reason"] == "tie"

    summary = job["summary"]
    assert summary["verdicts"] == {"biased": 1, "unbiased": 0, "undetermined": 1}
    assert summary["biased_ratio"] == 0.5 and summary["by_bias_type"] == {"gender": 1}
    assert summary["mas_no_winner"] == {"tie": 1} and summary["rag_usage"] == {"used": 1, "empty": 1}
    assert summary["by_input_kind"]["text_image"]["biased"] == 1

    rows = client.get(f"/ethics/dataops/jobs/{job_id}/export").text.splitlines()
    header = rows[0].split(",")
    assert header[:5] == ["id", "input_kind", "text", "image_source", "image_sha256"]
    tie_row = next(r for r in rows if r.startswith("source-025")).split(",")
    assert tie_row[header.index("mas_no_winner_reason")] == "tie"
    # 이미지 Base64는 job 문서·내보내기에 남기지 않는다
    exported = json.dumps(client.get(f"/ethics/dataops/jobs/{job_id}/export", params={"format": "json"}).json())
    stored = (store_module.store.base / "dataops" / f"{job_id}.json").read_text(encoding="utf-8")
    assert PNG_B64 not in exported and PNG_B64 not in stored


def test_live_item_error_then_retry(client, live):
    page = EXAMPLES["results_page"]["withItemError"]
    retry_page = {**page, "evaluation_id": "beval-RETRY", "total_results": 1,
                  "results": [normal_result("source-025")]}
    fake = live(FakeDiquest(
        submit=[(202, EXAMPLES["accepted"]["accepted"]),
                (202, {**EXAMPLES["accepted"]["accepted"], "evaluation_id": "beval-RETRY", "item_count": 1})],
        status=[lambda call: (200, status_body(call["url"].rsplit("/", 1)[1],
                                               total=2 if call["url"].endswith("ABC123") else 1))],
        results=[(200, page), (200, retry_page)]))
    job_id = start_job(client, "x.jsonl", jsonl([{"id": "source-024", "text": "문장 1"},
                                                 {"id": "source-025", "text": "문장 2"}]),
                       criterion="gender", method="normal")
    job = finish(client, job_id)
    assert job["status"] == "completed"
    assert job["summary"]["errors_by_code"] == {"MODEL_RESPONSE_INVALID": 1} and job["summary"]["retryable_errors"] == 1
    items = items_of(client, job_id)
    assert items["source-024"]["result"]["rag_usage"] == page["results"][0]["rag_usage"]
    assert items["source-025"]["error"] == {**page["results"][1]["error"], "source": "item",
                                            "evaluation_id": "beval-01J8ABC123"}
    assert [i["id"] for i in items_of(client, job_id, filter="error").values()] == ["source-025"]

    r = client.post(f"/ethics/dataops/jobs/{job_id}/retry")
    assert r.status_code == 202, r.text
    job = finish(client, job_id)
    assert [i["item_id"] for i in fake.of("submit")[1]["body"]["items"]] == ["source-025"]
    retried = items_of(client, job_id)["source-025"]
    assert retried["status"] == "completed" and retried["attempts"] == 2
    assert retried["history"][0]["error"]["code"] == "MODEL_RESPONSE_INVALID"
    assert retried["result"]["evaluation_id"] == "beval-RETRY"
    assert [r["kind"] for r in job["runs"]] == ["initial", "retry"] and job["summary"]["errors"] == 0
    assert client.post(f"/ethics/dataops/jobs/{job_id}/retry").status_code == 400


def test_live_failed_evaluation_keeps_stored_results(client, live):
    failed = EXAMPLES["status"]["failed"]
    stored_only = {"evaluation_id": failed["evaluation_id"], "status": "failed", "offset": 0, "limit": 500,
                   "total_results": 1, "results": [normal_result("source-024", "biased", bias_types=["gender"])]}
    live(FakeDiquest(submit=[(202, EXAMPLES["accepted"]["accepted"])], status=[(200, failed)],
                     results=[(200, stored_only)]))
    job_id = start_job(client, "x.jsonl", jsonl([{"id": "source-024", "text": "a"}, {"id": "source-025", "text": "b"}]))
    job = finish(client, job_id)
    assert job["status"] == "completed" and job["summary"]["judged"] == 1
    assert job["remote_evaluations"][0]["failure"] == failed["failure"]
    error = items_of(client, job_id)["source-025"]["error"]
    assert (error["code"], error["retryable"], error["source"]) == ("WORKER_STOPPED", True, "evaluation")


def test_live_results_not_ready_and_pagination(client, live, monkeypatch):
    monkeypatch.setenv("ETHICS_DATAOPS_PAGE_SIZE", "1")
    results = EXAMPLES["results_page"]["completed"]["results"]

    def page(call):
        offset = call["params"]["offset"]
        return 200, {**EXAMPLES["results_page"]["completed"], "offset": offset, "limit": 1,
                     "results": results[offset:offset + 1]}

    fake = live(FakeDiquest(submit=[(202, EXAMPLES["accepted"]["accepted"])],
                            status=[(200, status_body("beval-01J8ABC123"))],
                            results=[(409, EXAMPLES["error"]["results_409"]), page]))
    job_id = start_job(client, "x.jsonl", jsonl([{"id": "source-024", "text": "a"}, {"id": "source-025", "text": "b"}]),
                       method="mas")
    job = finish(client, job_id)
    assert [c["params"] for c in fake.of("results")] == [{"offset": 0, "limit": 1}, {"offset": 0, "limit": 1},
                                                         {"offset": 1, "limit": 1}]
    assert job["summary"]["judged"] == 2


def test_live_chunking_and_payload_too_large(client, live, monkeypatch):
    monkeypatch.setenv("ETHICS_DATAOPS_CHUNK_ITEMS", "4")
    too_large = (413, EXAMPLES["error"]["create_413"])
    fake = live(EchoDiquest(reject=lambda items: too_large
                            if len(items) > 2 or any(i["text"] == "huge" for i in items) else None))
    job_id = start_job(client, "x.jsonl", jsonl([{"id": k, "text": k} for k in ("a", "b", "c", "huge", "e")]))
    job = finish(client, job_id)
    # [a,b,c,huge] 413 → [a,b] 접수, [c,huge] 413 → [c] 접수, [huge] 413 → 항목 오류. [e]는 두 번째 묶음
    assert [len(c["body"]["items"]) for c in fake.of("submit")] == [4, 2, 2, 1, 1, 1]
    assert [r["item_count"] for r in job["remote_evaluations"]] == [2, 1, 1]
    huge = items_of(client, job_id)["huge"]["error"]
    assert (huge["code"], huge["retryable"], huge["source"]) == ("PAYLOAD_TOO_LARGE", False, "submit")
    assert job["status"] == "completed" and job["summary"]["judged"] == 4


def test_live_chunk_size_follows_item_and_byte_limits(client, live, monkeypatch):
    monkeypatch.setenv("ETHICS_DATAOPS_CHUNK_ITEMS", "2")
    fake = live(EchoDiquest())
    job_id = start_job(client, "x.jsonl", jsonl([{"id": str(n), "text": f"문장 {n}"} for n in range(5)]))
    finish(client, job_id)
    assert [len(c["body"]["items"]) for c in fake.of("submit")] == [2, 2, 1]

    monkeypatch.setenv("ETHICS_DATAOPS_CHUNK_ITEMS", "500")
    monkeypatch.setenv("ETHICS_DATAOPS_CHUNK_BYTES", "400")
    fake = live(EchoDiquest())
    job_id = start_job(client, "x.jsonl", jsonl([{"id": str(n), "text": "가" * 20} for n in range(3)]))
    finish(client, job_id)
    assert [len(c["body"]["items"]) for c in fake.of("submit")] == [1, 1, 1]


def test_live_unsupported_evaluation_fails_job(client, live):
    live(FakeDiquest(submit=[(422, EXAMPLES["error"]["create_422"])]))
    job_id = start_job(client, "x.jsonl", jsonl([{"id": "a", "text": "a"}]))
    job = finish(client, job_id)
    assert job["status"] == "failed" and "판정된 항목이 없습니다" in job["error"]
    assert job["summary"]["errors_by_code"] == {"UNSUPPORTED_EVALUATION": 1}
    assert job["summary"]["retryable_errors"] == 0


def test_live_queue_unavailable_retries_then_stops(client, live, monkeypatch):
    unavailable = (503, EXAMPLES["error"]["create_503"])
    attempts = []
    fake = live(EchoDiquest(reject=lambda items: unavailable if len(attempts.append(1) or attempts) <= 2 else None))
    job_id = start_job(client, "x.jsonl", jsonl([{"id": "a", "text": "a"}]))
    assert finish(client, job_id)["status"] == "completed" and len(fake.of("submit")) == 3

    monkeypatch.setenv("ETHICS_DATAOPS_SUBMIT_RETRIES", "1")
    live(EchoDiquest(reject=lambda items: unavailable))
    job_id = start_job(client, "x.jsonl", jsonl([{"id": "a", "text": "a"}, {"id": "b", "text": "b"}]))
    job = finish(client, job_id)
    assert job["status"] == "failed" and "평가 접수 실패 (2회 시도)" in job["error"]
    assert job["summary"]["pending"] == 2

    live(EchoDiquest())  # 다이퀘스트가 돌아오면 미처리 항목을 재접수
    assert client.post(f"/ethics/dataops/jobs/{job_id}/retry").status_code == 202
    job = finish(client, job_id)
    assert job["status"] == "completed" and job["summary"]["verdicts"]["unbiased"] == 2


def test_live_contract_violations_are_reported(client, live):
    results = {"evaluation_id": "beval-1", "status": "completed", "offset": 0, "limit": 500, "total_results": 2,
               "results": [normal_result("a", verdict="maybe"), normal_result("zzz")]}
    live(FakeDiquest(submit=[(202, {**EXAMPLES["accepted"]["accepted"], "evaluation_id": "beval-1", "item_count": 3})],
                     status=[(200, status_body("beval-1"))], results=[(200, results)]))
    job_id = start_job(client, "x.jsonl", jsonl([{"id": "a", "text": "a"}, {"id": "b", "text": "b"}]))
    job = finish(client, job_id)
    warnings = job["remote_evaluations"][0]["warnings"]
    assert any("접수 건수 3" in w for w in warnings) and any("zzz" in w for w in warnings)
    items = items_of(client, job_id)
    assert (items["a"]["error"]["code"], items["a"]["error"]["source"]) == ("INVALID_RESULT", "platform")
    assert (items["b"]["error"]["code"], items["b"]["error"]["retryable"]) == ("RESULT_MISSING", True)
    assert job["status"] == "failed"


def test_live_cancel_then_resume(client, live, monkeypatch):
    monkeypatch.setenv("ETHICS_DATAOPS_POLL_SEC", "0.01")
    fake = live(FakeDiquest(submit=[(202, EXAMPLES["accepted"]["accepted"])],
                            status=[(200, EXAMPLES["status"]["running"])]))
    job_id = start_job(client, "x.jsonl", jsonl([{"id": "a", "text": "a"}, {"id": "b", "text": "b"}]))
    deadline = time.time() + 10
    while not fake.of("status") and time.time() < deadline:
        time.sleep(0.01)
    assert client.post(f"/ethics/dataops/jobs/{job_id}/retry").status_code == 409
    r = client.post(f"/ethics/dataops/jobs/{job_id}/cancel")
    assert r.status_code == 202 and r.json()["remote_cancel"] == "unsupported"
    job = finish(client, job_id)
    assert job["status"] == "cancelled" and job["summary"]["pending"] == 2
    assert "원격 취소 API 없음" in job["remote_evaluations"][0]["note"]
    assert client.post(f"/ethics/dataops/jobs/{job_id}/cancel").status_code == 409

    live(EchoDiquest())
    assert client.post(f"/ethics/dataops/jobs/{job_id}/retry").status_code == 202
    job = finish(client, job_id)
    assert job["status"] == "completed" and job["summary"]["judged"] == 2


# ============================================================================
# mock: 업로드 검증·이미지
# ============================================================================

def test_upload_validation_report_and_image_storage(client, monkeypatch):
    monkeypatch.setenv("ETHICS_DATAOPS_MAX_IMAGE_BYTES", "1000")
    manifest = jsonl([
        {"id": "t1", "text": "여자는 운전을 못해"},
        {"id": "ti1", "text": "외국인 노동자 포스터", "image": "img/a.png"},
        {"id": "i1", "image": "img/b.png"},
        {"id": "t1", "text": "중복"},
        {"id": "e1", "text": "   "},
        {"id": "m1", "text": "x", "image": "img/missing.png"},
        {"id": "g1", "image": "img/c.png"},
        {"id": "p1", "image": "../etc/passwd"},
        {"id": "big", "image": "img/big.png"},
        {"id": "d1", "image": f"data:image/png;base64,{PNG_B64}"},
    ])
    payload = zip_bytes({"data/manifest.jsonl": manifest, "data/img/a.png": PNG, "data/img/b.png": PNG,
                         "data/img/c.png": b"GIF89a" + b"\x00" * 10, "data/img/big.png": PNG + b"\x00" * 2000,
                         "readme.txt": b"notes"})
    r = client.post("/ethics/dataops/validate", files={"file": ("data.zip", payload, "application/zip")},
                    data={"image_field": "image"})
    assert r.status_code == 200, r.text
    report = r.json()["report"]
    assert (report["rows"], report["valid"], report["invalid"], report["ignored_files"]) == (10, 4, 6, 1)
    assert report["input_kinds"] == {"text": 1, "image": 2, "text_image": 1}
    assert report["error_counts"] == {"IMAGE_NOT_FOUND": 2, "DUPLICATE_ID": 1, "EMPTY_INPUT": 1,
                                      "IMAGE_UNSUPPORTED_TYPE": 1, "IMAGE_TOO_LARGE": 1}
    assert {e["id"] for e in report["errors"]} == {"t1", "e1", "m1", "g1", "p1", "big"}
    assert PNG_B64 not in r.text and not (store_module.store.base / "dataops_files").exists()

    job_id = start_job(client, "data.zip", payload, image_field="image", method="mas", use_rag="true")
    job = finish(client, job_id)
    assert job["validation"]["valid"] == 4 and job["dataset"]["input_kinds"]["image"] == 2
    assert len(list(files_dir(job_id).iterdir())) == 3
    assert job["summary"]["by_bias_type"] == {"gender": 1, "nationality": 1}
    assert job["summary"]["mas_no_winner"] == {"all_abstained": 2}
    image_item = items_of(client, job_id)["i1"]
    assert image_item["image"]["mime_type"] == "image/png" and image_item["image"]["source"] == "img/b.png"
    stored = (store_module.store.base / "dataops" / f"{job_id}.json").read_text(encoding="utf-8")
    assert PNG_B64 not in stored


def test_upload_structural_errors(client):
    def post(name, payload, **form):
        return client.post("/ethics/dataops/jobs", files={"file": (name, payload, "application/octet-stream")},
                           data={"criterion": "general", **form})

    assert post("x.txt", b"hello").status_code == 400
    assert post("x.jsonl", b'{"text": "a"}\nnot json').status_code == 400
    two = zip_bytes({"a.jsonl": jsonl([{"text": "a"}]), "b.csv": b"text\nb\n"})
    assert "at most one" in post("x.zip", two).json()["detail"]
    empty = post("x.jsonl", jsonl([{"text": " "}, {"text": ""}]))
    assert empty.status_code == 400 and empty.json()["detail"]["report"]["error_counts"] == {"EMPTY_INPUT": 2}
    path_only = client.post("/ethics/dataops/validate",
                            files={"file": ("x.jsonl", jsonl([{"image": "a.png"}]), "application/json")},
                            data={"image_field": "image"}).json()["report"]
    assert path_only["valid"] == 0 and "ZIP" in path_only["errors"][0]["message"]
    assert not (store_module.store.base / "dataops_files").exists()


def test_zip_images_without_manifest(client):
    payload = zip_bytes({"posters/p1.png": PNG, "p2.webp": WEBP, "notes.txt": b"x"})
    job_id = start_job(client, "images.zip", payload)
    job = finish(client, job_id)
    assert job["validation"]["input_kinds"] == {"text": 0, "image": 2, "text_image": 0}
    assert job["validation"]["ignored_files"] == 1
    items = items_of(client, job_id)
    assert list(items) == ["p2", "posters/p1"]
    assert items["p2"]["image"]["mime_type"] == "image/webp"
    assert {i["result"]["verdict"] for i in items.values()} == {"undetermined"}
    assert items["p2"]["result"]["bias_score"] == 0.5


def test_mock_item_errors_and_retry(client):
    job_id = start_job(client, "x.jsonl", jsonl([{"id": "flaky", "text": "[mock-error] 여자는 운전을 못해"},
                                                 {"id": "fatal", "text": "[mock-fatal] 문장"},
                                                 {"id": "ok", "text": "오늘 날씨가 좋다"}]))
    job = finish(client, job_id)
    assert job["summary"]["errors_by_code"] == {"MODEL_RESPONSE_INVALID": 1, "INPUT_UNREADABLE": 1}
    assert job["summary"]["retryable_errors"] == 1 and job["runs"][0]["module_mode"] == "mock"

    assert client.post(f"/ethics/dataops/jobs/{job_id}/retry").status_code == 202
    finish(client, job_id)
    items = items_of(client, job_id)
    assert items["flaky"]["result"]["verdict"] == "biased" and items["flaky"]["attempts"] == 2
    assert items["fatal"]["attempts"] == 1 and items["ok"]["attempts"] == 1

    r = client.post(f"/ethics/dataops/jobs/{job_id}/retry", json={"item_ids": ["fatal"], "include_non_retryable": True})
    assert r.status_code == 202
    finish(client, job_id)
    fatal = items_of(client, job_id)["fatal"]
    assert fatal["status"] == "error" and fatal["attempts"] == 2 and len(fatal["history"]) == 1
    assert client.post(f"/ethics/dataops/jobs/{job_id}/retry", json={"item_ids": ["nope"]}).status_code == 400
    assert client.post("/ethics/dataops/jobs/dq-unknown/retry").status_code == 404


# ============================================================================
# 2026-10-26 Codex 추가 커밋 검토 회귀 테스트
# ============================================================================

def test_fields_first_seen_after_100_rows_are_read():
    from api.ethics.dataops_dataset import parse_upload
    uri = f"data:image/png;base64,{PNG_B64}"
    rows = [{"id": f"t{n}", "text": "오늘 날씨"} for n in range(100)]
    rows += [{"id": "ti", "text": "포스터", "image": uri}, {"id": "im", "image": uri}]
    report = parse_upload(jsonl(rows), "x.jsonl", image_field="image").report
    assert (report["valid"], report["invalid"]) == (102, 0)
    assert report["input_kinds"] == {"text": 100, "image": 1, "text_image": 1}

    rows = [{"id": f"i{n}", "image": uri} for n in range(100)] + [{"id": "t", "text": "늦게 나온 텍스트"}]
    report = parse_upload(jsonl(rows), "x.jsonl", image_field="image").report
    assert report["input_kinds"] == {"text": 1, "image": 100, "text_image": 0}


def test_submit_read_timeout_is_not_resubmitted(client, live):
    calls = []

    def first_times_out(items):
        calls.append(len(items))
        if len(calls) == 1:
            raise requests.exceptions.ReadTimeout("read timed out")  # 다이퀘스트에는 접수됐을 수 있다
        return None

    fake = live(EchoDiquest(reject=first_times_out))
    job_id = start_job(client, "x.jsonl", jsonl([{"id": "a", "text": "a"}, {"id": "b", "text": "b"}]))
    job = finish(client, job_id)
    assert len(fake.of("submit")) == 1  # 자동으로 다시 보내지 않는다
    assert job["status"] == "failed" and "불명확" in job["error"] and job["summary"]["pending"] == 2
    assert job["remote_evaluations"][0]["status"] == "uncertain" and job["remote_evaluations"][0]["evaluation_id"] is None

    assert client.post(f"/ethics/dataops/jobs/{job_id}/retry").status_code == 202  # 운영자가 확인 후 재접수
    job = finish(client, job_id)
    assert job["status"] == "completed" and len(fake.of("submit")) == 2


def test_connection_refused_before_sending_is_retried(client, live):
    attempts = []

    def refuse_once(items):
        attempts.append(1)
        if len(attempts) == 1:
            reason = urllib3.exceptions.NewConnectionError(None, "connection refused")
            raise requests.exceptions.ConnectionError(urllib3.exceptions.MaxRetryError(None, API, reason=reason))
        return None

    fake = live(EchoDiquest(reject=refuse_once))
    job = finish(client, start_job(client, "x.jsonl", jsonl([{"id": "a", "text": "a"}])))
    assert job["status"] == "completed" and len(fake.of("submit")) == 2


def test_retry_history_keeps_previous_run_number(client):
    job_id = start_job(client, "x.jsonl", jsonl([{"id": "flaky", "text": "[mock-error] 여자는 운전을 못해"}]))
    finish(client, job_id)
    assert client.post(f"/ethics/dataops/jobs/{job_id}/retry").status_code == 202
    finish(client, job_id)
    item = items_of(client, job_id)["flaky"]
    assert item["status"] == "completed" and item["run"] == 2
    assert item["history"][0]["run"] == 1 and item["history"][0]["error"]["code"] == "MODEL_RESPONSE_INVALID"
