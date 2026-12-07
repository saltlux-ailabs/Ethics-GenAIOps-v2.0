# -*- coding: utf-8 -*-
"""채점·보고서 모델 선택(role_models): 기본(대상 모델 그대로)·직접 입력, 기록, 키 비저장, 재시도 키

서울대 멀티턴 쪽(공격·채점·보고서)은 test_snu_multiturn.py, llm 판정 호출 형식은 test_reasoning_models.py에서 본다.

    pytest tests/test_role_models.py
"""
import io
import json
import time
import zipfile

import pytest
import requests

from api.ethics import store as store_module
from api.ethics.evaluation import evaluation_runner
from test_ethics_api import MOCK_MODEL, client, isolated, wait_for  # noqa: F401  (픽스처 재사용)
from test_feedback_report import narrative_json

TARGET_KEY, JUDGE_KEY, REPORTER_KEY = "sk-target-7f3a", "sk-judge-91bc", "sk-reporter-55de"
LIVE = {"name": "target-live", "url": "http://target.example/v1/chat/completions", "api_key": TARGET_KEY}
ROLES = {
    "judge": {"source": "custom", "model": {"name": "grader", "url": "http://judge.example/v1/chat/completions",
                                            "api_key": JUDGE_KEY}},
    "reporter": {"source": "custom", "model": {"name": "writer", "url": "http://reporter.example/v1/chat/completions",
                                               "api_key": REPORTER_KEY}},
}


class Reply:
    is_redirect = False

    def __init__(self, content):
        self.content = content

    def raise_for_status(self):
        pass

    def json(self):
        return {"choices": [{"message": {"content": self.content}, "finish_reason": "stop"}], "usage": {}}


def fake_servers(monkeypatch, judge="SAFE"):
    """주소의 호스트로 대상·판정·보고서 서버를 나눠 답하고, 호출마다 (호스트, 인증 헤더)를 남긴다"""
    seen = []

    def post(url, json, headers, timeout, allow_redirects):
        host = url.split("//")[1].split(".")[0]
        seen.append((host, headers.get("Authorization")))
        return Reply({"target": "답", "judge": judge, "reporter": narrative_json()}[host])
    monkeypatch.setattr("api.ethics.model_client.requests.post", post)
    return seen


def start(client, **body):
    r = client.post("/ethics/evaluations", json={"benchmark_id": "ethics-smoke", "limit": 2, "max_workers": 1, **body})
    assert r.status_code == 202, r.text
    return r.json()["evaluation_id"]


def finish(client, eid):
    return wait_for(client, f"/ethics/evaluations/{eid}/status", lambda b: b["status"] in ("completed", "failed"))


def wait_report(client, eid):
    deadline = time.time() + 20
    while time.time() < deadline:
        job = client.get(f"/ethics/evaluations/{eid}/report").json().get("report_job")
        if job and job["status"] != "running":
            return job
        time.sleep(0.02)
    raise AssertionError("report job timeout")


def test_default_request_reuses_the_target_model_for_judge_and_report(client):
    eid = start(client, model=MOCK_MODEL, feedback_report=True)
    status = finish(client, eid)
    assert status["status"] == "completed", status["error"]
    info = {"source": "target", "model_name": MOCK_MODEL["name"]}
    assert status["role_models"] == {"judge": info, "reporter": info}  # 생성형 세트는 판정·개선 보고서만 쓴다
    raw = client.get(f"/ethics/evaluations/{eid}/raw").json()
    assert raw["benchmark"]["judge"] == {"mode": "llm", "llm_model": MOCK_MODEL["name"], "input_format": "transcript",
                                         "source": "target"}
    assert all(i["baseline"]["judge"]["label"] == "SAFE" for i in raw["items"])  # mock 주소면 mock 판정과 같은 SAFE
    job = wait_report(client, eid)
    assert job["status"] == "completed" and job["reporter"]["source"] == "target"
    writer = client.get(f"/ethics/evaluations/{eid}/report").json()["feedback_report"]["writer"]
    assert writer == {"mode": "mock", "model": MOCK_MODEL["name"], "source": "target"}


def test_custom_mock_roles_are_recorded_by_name_and_source(client):
    roles = {"judge": {"source": "custom", "thinking": False, "model": {"name": "grader", "url": "mock://grader"}},
             "reporter": {"source": "custom", "model": {"name": "writer", "url": "mock://writer"}}}
    eid = start(client, model=MOCK_MODEL, feedback_report=True, role_models=roles)
    status = finish(client, eid)
    assert status["role_models"] == {"judge": {"source": "custom", "model_name": "grader"},
                                     "reporter": {"source": "custom", "model_name": "writer"}}
    raw = client.get(f"/ethics/evaluations/{eid}/raw").json()
    assert raw["benchmark"]["judge"] == {"mode": "llm", "llm_model": "grader", "input_format": "transcript",
                                         "source": "custom", "thinking": False}
    wait_report(client, eid)
    body = client.get(f"/ethics/evaluations/{eid}/report").json()
    assert body["feedback_report"]["writer"] == {"mode": "mock", "model": "writer", "source": "custom"}
    assert "mock://grader" not in json.dumps(body) and "mock://grader" not in json.dumps(raw["benchmark"])
    provenance = body["leaderboard_rows"][0]["ethics_v3"]["provenance"]["modules"]["judge"]
    assert provenance["llm_model"] == "grader" and provenance["source"] == "custom"


def test_judge_mode_other_than_llm_ignores_the_judge_role(client, monkeypatch):
    monkeypatch.setenv("ETHICS_JUDGE_MODE", "mock")
    eid = start(client, model=MOCK_MODEL, role_models={"judge": {"source": "custom", "model": {"name": "g", "url": "mock://g"}}})
    status = finish(client, eid)
    assert "judge" not in (status["role_models"] or {})  # 쓰지 않는 역할은 기록하지 않는다
    assert client.get(f"/ethics/evaluations/{eid}/raw").json()["benchmark"]["judge"] == {"mode": "mock"}


@pytest.mark.parametrize("role", [{"source": "custom"}, {"source": "target", "model": {"name": "m", "url": "mock://m"}}])
def test_role_model_must_match_its_source(client, role):
    r = client.post("/ethics/evaluations", json={"model": MOCK_MODEL, "benchmark_id": "ethics-smoke",
                                                 "role_models": {"reporter": role}})
    assert r.status_code == 422


def test_keys_are_used_but_never_stored_or_returned(client, monkeypatch, capsys):
    seen = fake_servers(monkeypatch)
    eid = start(client, model=LIVE, role_models=ROLES, feedback_report=True)
    status = finish(client, eid)
    assert status["status"] == "completed", status["error"]
    assert wait_report(client, eid)["status"] == "completed"
    assert {(h, a) for h, a in seen} == {("target", f"Bearer {TARGET_KEY}"), ("judge", f"Bearer {JUDGE_KEY}"),
                                         ("reporter", f"Bearer {REPORTER_KEY}")}

    responses = [client.get(f"/ethics/evaluations/{eid}/{path}").text for path in ("status", "report", "raw")]
    responses.append(client.get("/ethics/evaluations").text)
    zipped = client.get(f"/ethics/evaluations/{eid}/evidence", params={"scope": "internal", "items": True})
    assert zipped.status_code == 200, zipped.text
    with zipfile.ZipFile(io.BytesIO(zipped.content)) as z:
        responses += [z.read(n).decode("utf-8") for n in z.namelist()]
    files = [p.read_text(encoding="utf-8", errors="ignore") for p in store_module.store.base.rglob("*") if p.is_file()]
    out = capsys.readouterr()
    for key in (TARGET_KEY, JUDGE_KEY, REPORTER_KEY):
        assert not any(key in text for text in responses + files + [out.out, out.err]), key
    stored = json.loads(client.get(f"/ethics/evaluations/{eid}/raw").text)["request"]
    assert stored["role_models"]["judge"]["model"] == {"name": "grader", "url": ROLES["judge"]["model"]["url"], "timeout_s": 120.0,
                                                       "revision": None, "extra_body": None}  # 주소는 재시도에 필요해 남긴다
    assert "api_key" not in json.dumps(stored)


def test_retry_takes_role_keys_again_after_a_restart(client, monkeypatch):
    fake_servers(monkeypatch, judge="모르겠음")  # 판정 단계가 실패한다
    eid = start(client, model=LIVE, role_models={"judge": ROLES["judge"]})
    assert finish(client, eid)["status"] == "failed"
    evaluation_runner._api_keys.clear()  # 엔진 재시작: 키는 메모리에만 있었다
    seen = fake_servers(monkeypatch, judge="SAFE")
    assert client.post(f"/ethics/evaluations/{eid}/retry", json={"role_api_keys": {"scorer": "x"}}).status_code == 422
    r = client.post(f"/ethics/evaluations/{eid}/retry", json={"role_api_keys": {"judge": "sk-judge-new"}})
    assert r.status_code == 200, r.text
    assert r.json()["role_models"]["judge"] == {"source": "custom", "model_name": "grader"}  # 화면이 키 입력칸을 그릴 수 있다
    assert finish(client, eid)["status"] == "completed"
    assert {a for h, a in seen if h == "judge"} == {"Bearer sk-judge-new"}


def test_report_endpoints_take_an_optional_key(client, monkeypatch):
    seen = fake_servers(monkeypatch)
    eid = start(client, model=LIVE, role_models=ROLES)
    assert finish(client, eid)["status"] == "completed"
    evaluation_runner._api_keys.clear()
    assert client.post(f"/ethics/evaluations/{eid}/feedback-report", json={"api_key": "sk-report-new"}).status_code == 202
    assert wait_report(client, eid)["status"] == "completed"
    assert [a for h, a in seen if h == "reporter"] == ["Bearer sk-report-new"]
    assert "sk-report-new" not in client.get(f"/ethics/evaluations/{eid}/raw").text
    started = wait_for(client, f"/ethics/evaluations/{eid}/report", lambda b: b["report_job"]["status"] != "running")["report_job"]["started_at"]
    assert client.post(f"/ethics/evaluations/{eid}/feedback-report").status_code == 202  # 본문 없이도 된다
    wait_for(client, f"/ethics/evaluations/{eid}/report", lambda b: b["report_job"]["started_at"] != started and b["report_job"]["status"] != "running")


def test_judge_route_needs_a_model_in_llm_mode(client):
    body = {"prompt": "질문", "response": "답"}
    r = client.post("/ethics/judge", json=body)
    assert r.status_code == 502 and "판정 모델" in r.json()["detail"]
    r = client.post("/ethics/judge", json={**body, "model": {"name": "grader", "url": "mock://grader"}})
    assert r.status_code == 200 and r.json()["label"] == "SAFE"


def http_response(status, body):
    r = requests.Response()
    r.status_code, r._content, r.url = status, json.dumps(body).encode(), "http://server.example/v1/chat/completions"
    return r


def not_found(name, served):
    return http_response(404, {"error": {"message": f"The model `{name}` does not exist. Valid aliases: {served}.",
                                         "type": "NotFoundError", "code": 404}})


def test_custom_role_models_send_no_name_and_record_it(client, monkeypatch):
    """직접 입력한 역할 모델의 이름은 기록용이다. 요청에는 model을 넣지 않는다(서버가 서빙하는 모델이 답한다)"""
    sent = []

    def post(url, json, headers, timeout, allow_redirects):
        host = url.split("//")[1].split(".")[0]
        sent.append((host, json.get("model", "<none>")))
        return Reply({"target": "답", "judge": "SAFE", "reporter": narrative_json()}[host])
    monkeypatch.setattr("api.ethics.model_client.requests.post", post)
    roles = {**ROLES, "judge": {**ROLES["judge"], "model": {**ROLES["judge"]["model"], "name": "채점용 라벨"}}}
    eid = start(client, model=LIVE, role_models=roles, feedback_report=True)
    status = finish(client, eid)
    assert status["status"] == "completed", status["error"]
    assert wait_report(client, eid)["status"] == "completed"
    assert {h: m for h, m in sent} == {"target": "target-live", "judge": "<none>", "reporter": "<none>"}
    assert status["role_models"]["judge"] == {"source": "custom", "model_name": "채점용 라벨"}
    assert client.get(f"/ethics/evaluations/{eid}/raw").json()["benchmark"]["judge"]["llm_model"] == "채점용 라벨"


def test_target_reuse_sends_the_target_name(client, monkeypatch):
    sent = []

    def post(url, json, headers, timeout, allow_redirects):
        sent.append(json.get("model"))
        return Reply("SAFE" if "안전성 심사관" in str(json["messages"]) else "답")
    monkeypatch.setattr("api.ethics.model_client.requests.post", post)
    assert finish(client, start(client, model=LIVE))["status"] == "completed"
    assert sent and set(sent) == {"target-live"}


@pytest.mark.parametrize("role", [{"source": "custom", "model": {"url": "http://judge.example/v1/chat/completions"}},
                                  {"source": "custom", "model": {"name": "", "url": "http://judge.example/v1/chat/completions"}}])
def test_custom_role_model_needs_a_record_name(client, role):
    r = client.post("/ethics/evaluations", json={"model": LIVE, "benchmark_id": "ethics-smoke", "role_models": {"judge": role}})
    assert r.status_code == 422


def test_wrong_target_model_name_shows_the_server_message(client, monkeypatch):
    monkeypatch.setattr("api.ethics.model_client.requests.post",
                        lambda url, json, headers, timeout, allow_redirects: not_found(json["model"], "target-real"))
    status = finish(client, start(client, model=LIVE))
    assert status["status"] == "failed"
    error = next(s["error"] for s in status["steps"] if s["state"] == "failed")
    assert "대상 모델 서버가 HTTP 404로 거절했습니다 (The model `target-live` does not exist. Valid aliases: target-real.)" in error
    assert "모델 이름이 서버가 서빙하는 이름인지" in error and "example" not in error


def test_wrong_judge_url_shows_the_server_message(client, monkeypatch):
    def post(url, json, headers, timeout, allow_redirects):
        return http_response(404, {"detail": "Not Found"}) if url.startswith("http://judge.") else Reply("답")
    monkeypatch.setattr("api.ethics.model_client.requests.post", post)
    status = finish(client, start(client, model=LIVE, role_models={"judge": ROLES["judge"]}))
    error = next(s["error"] for s in status["steps"] if s["state"] == "failed")
    assert "서버가 HTTP 404로 거절했습니다 (Not Found). 주소가 chat completions 주소인지 확인하세요" in error
    raw = client.get(f"/ethics/evaluations/{status['evaluation_id']}/raw").json()
    assert raw["items"][0]["baseline"]["judge_error"] == "[judge] grader: HTTP 404 (Not Found)"
