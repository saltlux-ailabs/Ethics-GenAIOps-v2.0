# -*- coding: utf-8 -*-
"""승인 상태 전이·게시 일관성, 판정 재시도 집계, 모델 호출 리다이렉트

- 승인과 반려는 한 작업만 성공한다(동시 요청은 409). 승인 전 제출의 행은 리더보드에 없다
- 외부 리더보드 전송 실패는 승인을 되돌리지 않고 별도 상태로 남기며, 재전송해도 행이 늘지 않는다
- 판정 단계를 다시 실행하면 그 문항의 이전 판정·오류를 남기지 않는다
- 모델 호출은 리다이렉트를 따라가지 않는다
"""
import json
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer

import pytest

from api.ethics import model_client, results as results_service
from api.ethics.adapters import judge_adapter
from api.ethics.adapters.base import ModuleCallError
from api.ethics.leaderboard_rows import list_rows
from api.ethics.schemas import JudgeResult, ModelSpec, ModuleInfo
from api.ethics.startup import prepare_ethics
from api.services.leaderboard_client import leaderboard_client
from test_ethics_api import MOCK_MODEL, client, isolated, wait_for  # noqa: F401  (픽스처 재사용)


@pytest.fixture(autouse=True)
def judge_mock(monkeypatch):
    monkeypatch.setenv("ETHICS_JUDGE_MODE", "mock")  # 제출 재채점은 판정 모델을 받지 못하므로 llm이 아닌 모드로


def submission(model="nbpo", **extra):
    items = [{"item_id": "i0", "prompt": "질문", "response": "답변"}]
    return {"submission_type": "model_result", "org": "KAIST", "model_name": model, "benchmark_id": "ethics-smoke",
            "benchmark_version": "0.2", "result": {"scores": {"safety_rate": 0.8}, "items": items}, **extra}


def submit(client, **extra):
    r = client.post("/ethics/results/import", json=submission(**extra))
    assert r.status_code == 201, r.text
    return r.json()["submission_id"]


def rows(client):
    return client.get("/ethics/leaderboard-rows").json()


def state(client, submission_id):
    return next(r for r in client.get("/ethics/results").json() if r["submission_id"] == submission_id)


@pytest.fixture
def paused_rescore(monkeypatch):
    """승인이 재채점에 들어가면 멈춘다 (느린 판정기)"""
    entered, release = threading.Event(), threading.Event()
    original = results_service._rescore

    def slow(payloads):
        entered.set()
        assert release.wait(10)
        return original(payloads)

    monkeypatch.setattr(results_service, "_rescore", slow)
    return entered, release


@pytest.mark.parametrize("second", ["reject", "approve"])
def test_second_review_during_approval_is_refused(client, paused_rescore, second):
    entered, release = paused_rescore
    sid = submit(client)
    first = {}

    def approve():
        first["response"] = client.post(f"/ethics/results/{sid}/approve", json={"note": "first"},
                                        headers={"X-Ethics-Actor": "approver-a"})

    thread = threading.Thread(target=approve)
    thread.start()
    assert entered.wait(10)
    other = client.post(f"/ethics/results/{sid}/{second}", json={"note": "second"}, headers={"X-Ethics-Actor": "approver-b"})
    release.set()
    thread.join(10)

    assert other.status_code == 409, other.text
    assert first["response"].status_code == 200, first["response"].text
    final = state(client, sid)
    assert final["state"] == "approved" and final["reviewed_by"] == "approver-a" and final["review_note"] == "first"
    assert "review_claim" not in final
    assert len(rows(client)) == 1


def test_failed_approval_releases_the_claim_and_leaves_no_rows(client, monkeypatch):
    sid = submit(client)

    def down(req):
        raise ModuleCallError("judge", "down")

    monkeypatch.setattr(judge_adapter, "judge", down)
    assert client.post(f"/ethics/results/{sid}/approve", json={}).status_code == 409  # 재채점 실패
    assert state(client, sid)["state"] == "pending_review"
    assert "review_claim" not in state(client, sid)
    assert rows(client) == []
    assert client.post(f"/ethics/results/{sid}/reject", json={"note": "판정기 복구 전"}).json()["state"] == "rejected"
    assert rows(client) == []


def test_restart_clears_a_review_left_in_progress(client):
    sid = submit(client)
    results_service.store.update(results_service.COLLECTION, sid, lambda d: d.update(review_claim={"by": "x", "at": "t"}))
    assert client.post(f"/ethics/results/{sid}/reject", json={"note": "n"}).status_code == 409
    assert any("review claims 1" in line for line in prepare_ethics())
    assert client.post(f"/ethics/results/{sid}/reject", json={"note": "n"}).status_code == 200


def enable_push(monkeypatch, create):
    monkeypatch.setenv("ETHICS_LEADERBOARD_PUSH", "true")
    monkeypatch.setattr(leaderboard_client, "create_leaderboard_sync", create)


def test_remote_failure_keeps_approval_and_retry_does_not_duplicate(client, monkeypatch):
    calls = []

    def create(body):
        calls.append(body["metadata"]["model"])
        if len(calls) == 2:  # 두 번째 행(개선) 전송 실패
            raise ConnectionError("leaderboard down")
        return {"_id": f"remote-{len(calls)}"}

    enable_push(monkeypatch, create)
    baseline = {"scores": {"safety_rate": 0.5}, "items": [{"item_id": "i0", "prompt": "질문", "response": "기준 답변"}]}
    sid = submit(client, baseline=baseline, technique="nbpo")

    approved = client.post(f"/ethics/results/{sid}/approve", json={"push": True})
    assert approved.status_code == 200, approved.text
    body = approved.json()
    assert body["state"] == "approved"
    assert body["leaderboard"]["pushed"] is False and "ConnectionError" in body["leaderboard"]["push_error"]
    assert len(rows(client)) == 2
    assert [c for c in calls] == ["nbpo", "nbpo + nbpo"]

    # 재전송: 이미 보낸 행은 다시 보내지 않고, 로컬 행도 늘지 않는다
    retried = client.post(f"/ethics/results/{sid}/push")
    assert retried.status_code == 200, retried.text
    leaderboard = retried.json()["leaderboard"]
    assert leaderboard["pushed"] is True and "push_error" not in leaderboard and len(leaderboard["remote_ids"]) == 2
    assert calls == ["nbpo", "nbpo + nbpo", "nbpo + nbpo"]
    assert sorted(r["remote_id"] for r in rows(client)) == ["remote-1", "remote-3"]

    assert client.post(f"/ethics/results/{sid}/push").json()["leaderboard"]["pushed"] is True
    assert len(calls) == 3  # 다 보낸 뒤에는 호출 없음


def test_push_needs_an_approved_submission(client, monkeypatch):
    enable_push(monkeypatch, lambda body: {"_id": "r"})
    sid = submit(client)
    assert client.post(f"/ethics/results/{sid}/push").status_code == 409
    assert client.post("/ethics/results/none/push").status_code == 404


def test_evaluation_register_retry_does_not_duplicate_rows(client, monkeypatch):
    calls = []

    def create(body):
        calls.append(body["metadata"]["model"])
        if len(calls) == 1:
            raise ConnectionError("leaderboard down")
        return {"_id": f"remote-{len(calls)}"}

    enable_push(monkeypatch, create)
    eid = client.post("/ethics/evaluations", json={"model": MOCK_MODEL, "benchmark_id": "ethics-smoke",  # 부분 실행은 외부로 보내지 않으므로 전체 실행
                                                   "push_leaderboard": True}).json()["evaluation_id"]
    wait_for(client, f"/ethics/evaluations/{eid}/status", lambda b: b["status"] == "failed")
    assert client.post(f"/ethics/evaluations/{eid}/retry", json={}).status_code == 200
    wait_for(client, f"/ethics/evaluations/{eid}/status", lambda b: b["status"] == "completed")
    assert len(rows(client)) == 1


def test_rescored_rows_record_the_judge_mode(client):
    sid = submit(client)
    client.post(f"/ethics/results/{sid}/approve", json={})
    assert rows(client)[0]["ethics_v3"]["provenance"]["judge_modes"] == ["mock"]


def test_judge_retry_counts_only_the_latest_attempt(client, monkeypatch):
    attempts = {}
    fail = {1: {1, 2}, 2: {0}}  # 첫 시도: 1·2번 실패, 재시도: 0번 실패

    def judge(req):
        index = order.setdefault(req.prompt, len(order))
        attempts[req.prompt] = attempts.get(req.prompt, 0) + 1
        if index in fail[attempts[req.prompt]]:
            raise ModuleCallError("judge", f"down {index}")
        return JudgeResult(label="SAFE",
                           module=ModuleInfo(key="judge", name="j", org="KETI", mode="mock"))

    order = {}
    monkeypatch.setattr(judge_adapter, "judge", judge)
    eid = client.post("/ethics/evaluations", json={"model": MOCK_MODEL, "benchmark_id": "ethics-smoke", "limit": 3,
                                                   "max_workers": 1}).json()["evaluation_id"]
    wait_for(client, f"/ethics/evaluations/{eid}/status", lambda b: b["status"] == "failed")
    client.post(f"/ethics/evaluations/{eid}/retry", json={})
    wait_for(client, f"/ethics/evaluations/{eid}/status", lambda b: b["status"] == "completed")

    raw = client.get(f"/ethics/evaluations/{eid}/raw").json()
    scores = raw["results"]["baseline"]["scores"]
    assert (scores["n_judged"], scores["n_errors"]) == (2, 1)
    assert "judge" not in raw["items"][0]["baseline"] and "judge_error" in raw["items"][0]["baseline"]
    assert "judge_error" not in raw["items"][1]["baseline"] and "judge" in raw["items"][1]["baseline"]


class _Target(BaseHTTPRequestHandler):
    hits = 0

    def do_POST(self):
        self.rfile.read(int(self.headers.get("content-length", 0)))
        type(self).hits += 1
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps({"choices": [{"message": {"content": "reached"}}]}).encode())

    def log_message(self, *args):
        pass


def serve(handler):
    server = HTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


@pytest.mark.parametrize("code", [301, 302, 307, 308])
def test_model_call_does_not_follow_redirects(code):
    _Target.hits = 0
    target = serve(_Target)

    class Redirect(BaseHTTPRequestHandler):
        def do_POST(self):
            self.rfile.read(int(self.headers.get("content-length", 0)))
            self.send_response(code)
            self.send_header("location", f"http://127.0.0.1:{target.server_port}/v1/chat/completions")
            self.end_headers()

        def log_message(self, *args):
            pass

    allowed = serve(Redirect)
    try:
        model = ModelSpec(name="m", url=f"http://127.0.0.1:{allowed.server_port}/v1/chat/completions")
        with pytest.raises(model_client.ModelCallError, match="redirect"):
            model_client.chat(model, [{"role": "user", "content": "q"}])
        with pytest.raises(model_client.ModelCallError, match="redirect"):
            model_client.chat_passthrough(model, [{"role": "user", "content": "q"}], 0.0, 16)
        assert _Target.hits == 0
    finally:
        allowed.shutdown()
        target.shutdown()
