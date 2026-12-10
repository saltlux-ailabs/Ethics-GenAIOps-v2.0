# -*- coding: utf-8 -*-
"""실패·중단·일시정지한 평가를 설정을 바꿔 같은 ID로 재실행하는 테스트

    pytest tests/test_evaluation_restart.py
"""
import threading

import pytest

from api.ethics import evaluation as evaluation_module
from api.ethics import store as store_module
from api.ethics.evaluation import EvaluationRunner, apply_change, evaluation_runner, needs_revalidate
from api.ethics.leaderboard_rows import rows_of
from api.ethics.schemas import RunConfigChange
from tests.test_evaluation_control import (  # noqa: F401  (isolated·client는 fixture)
    MOCK_MODEL, TIMEOUT, Gate, client, isolated, start, status_of, stored, thread_of, wait_until, wait_until_done,
)

BROKEN_URL = "mock://broken"


@pytest.fixture
def broken_url(monkeypatch):
    """BROKEN_URL로 부르면 실패하는 모델. 다른 주소는 실제 mock 응답"""
    real = EvaluationRunner._generate

    def generate(model, gen, messages):
        if model.url == BROKEN_URL:
            raise RuntimeError("connection refused")
        return real(model, gen, messages)
    monkeypatch.setattr(EvaluationRunner, "_generate", staticmethod(generate))


def start_with(client, model, limit=3, **extra):
    body = {"model": model, "benchmark_id": "ethics-smoke", "limit": limit, "max_workers": 1, **extra}
    res = client.post("/ethics/evaluations", json=body)
    assert res.status_code == 202, res.text
    return res.json()["evaluation_id"]


def failed_run(client):
    eid = start_with(client, {**MOCK_MODEL, "url": BROKEN_URL})
    st = wait_until_done(client, eid)
    assert st["status"] == "failed" and st["steps"][1]["state"] == "failed"
    return eid


def retry(client, eid, actor="alice", **body):
    return client.post(f"/ethics/evaluations/{eid}/retry", json=body, headers={"X-Ethics-Actor": actor})


# ----------------------------------------------------------------- 바뀐 항목 판단 (순수 함수)

def stored_request(**overrides):
    return {"model": {"name": "m", "url": "mock://m", "timeout_s": 120.0}, "benchmark_id": "ethics-smoke",
            "max_workers": 4, **overrides}


def test_connection_change_resumes_and_condition_change_revalidates():
    _, _, url = apply_change(stored_request(), RunConfigChange(model={"url": "mock://other"}), {})
    assert [c["field"] for c in url] == ["model.url"] and not needs_revalidate(url)
    _, _, live = apply_change(stored_request(), RunConfigChange(model={"url": "http://h/v1/chat/completions"}), {})
    assert needs_revalidate(live)  # mock↔실제 주소 전환은 평가 조건
    _, _, name = apply_change(stored_request(), RunConfigChange(model={"name": "m2"}), {})
    assert needs_revalidate(name)
    _, _, gen = apply_change(stored_request(), RunConfigChange(generation_config={"temperature": 0.5}), {})
    assert [c["field"] for c in gen] == ["generation_config"] and needs_revalidate(gen)
    assert gen[0]["after"]["temperature"] == 0.5


def test_unchanged_values_and_untouched_fields_are_not_changes():
    """같은 값을 다시 넣거나, 예전 요청에 빠진 항목(role_models)이 있어도 넣지 않은 항목은 바뀐 것으로 보지 않는다"""
    new, _, changes = apply_change(stored_request(), RunConfigChange(model={"name": "m", "url": "mock://m"}, max_workers=4), {})
    assert changes == [] and new == stored_request()
    new, _, changes = apply_change(stored_request(), RunConfigChange(max_workers=2), {})
    assert [c["field"] for c in changes] == ["max_workers"] and "role_models" not in new


def test_role_keys_stay_in_memory():
    change = RunConfigChange(role_models={"judge": {"source": "custom", "model": {
        "name": "judge-x", "url": "mock://judge", "api_key": "sk-judge"}}})
    new, keys, changes = apply_change(stored_request(), change, {"target": "sk-target"})
    assert keys == {"target": "sk-target", "judge": "sk-judge"}
    assert "api_key" not in new["role_models"]["judge"]["model"]
    assert "sk-judge" not in str(changes)
    # 역할을 평가 모델 그대로로 되돌리면 그 역할 키는 버린다
    _, keys, _ = apply_change(new, RunConfigChange(role_models={}), keys)
    assert keys == {"target": "sk-target"}


def test_invalid_change_is_value_error():
    with pytest.raises(ValueError):
        apply_change(stored_request(), RunConfigChange(role_models={"judge": {"source": "custom"}}), {})


# ----------------------------------------------------------------- 재실행 API

def test_failed_run_resumes_from_failed_step_with_new_url(client, broken_url):
    eid = failed_run(client)
    res = retry(client, eid, change={"model": {"url": "mock://luxia"}})
    assert res.status_code == 200, res.text
    done = wait_until_done(client, eid)
    assert done["status"] == "completed" and done["evaluation_id"] == eid
    doc = stored(eid)
    assert doc["request"]["model"]["url"] == "mock://luxia"
    [record] = doc["restarts"]
    assert record["by"] == "alice" and record["from_status"] == "failed"
    assert (record["from_step"], record["restart_step"]) == ("baseline", "baseline")  # 연결 설정만 바꿔 이어 감
    assert record["changes"] == [{"field": "model.url", "before": BROKEN_URL, "after": "mock://luxia"}]
    assert len(rows_of(eid)) == 1


def test_condition_change_restarts_from_validate_with_new_name(client, broken_url):
    eid = failed_run(client)
    res = retry(client, eid, change={"model": {"name": "luxia4-27b", "url": "mock://luxia"},
                                     "generation_config": {"temperature": 0.7, "max_tokens": 256}})
    assert res.status_code == 200, res.text
    done = wait_until_done(client, eid)
    assert done["status"] == "completed" and done["model_name"] == "luxia4-27b"
    assert done["steps"][1]["org"] == "luxia4-27b"  # 단계 표시도 새 요청으로 다시 만든다
    doc = stored(eid)
    assert doc["benchmark"]["generation"]["temperature"] == 0.7 and doc["benchmark"]["generation"]["max_tokens"] == 256
    assert "generation_config.temperature" in doc["explicit_fields"]
    [record] = doc["restarts"]
    assert record["restart_step"] == "validate"
    assert {c["field"] for c in record["changes"]} == {"model.name", "model.url", "generation_config"}
    assert all(i["baseline"].get("error") is None for i in doc["items"])


def test_cancelled_run_restarts_from_cancelled_step(client, monkeypatch):
    gate = Gate(monkeypatch)
    eid = start(client, limit=3)
    wait_until(lambda: gate.started == 1, "first call in flight")
    assert client.post(f"/ethics/evaluations/{eid}/cancel").status_code == 200
    gate.release(100)
    thread_of(eid).join(TIMEOUT)

    res = retry(client, eid)
    assert res.status_code == 200, res.text
    assert res.json()["cancelled_at"] is None
    done = wait_until_done(client, eid)
    assert done["status"] == "completed"
    doc = stored(eid)
    assert "cancelled_at" not in doc and "cancelled_by" not in doc
    assert doc["restarts"][0]["from_status"] == "cancelled" and doc["restarts"][0]["restart_step"] == "baseline"


def test_retry_right_after_cancel_waits_for_previous_thread(client, monkeypatch):
    """중단 직후(이전 실행의 요청이 아직 돌아오지 않음) 재실행해도 이전 실행이 새 문서를 덮지 않는다"""
    gate = Gate(monkeypatch)
    eid = start(client, limit=3)
    wait_until(lambda: gate.started == 1, "first call in flight")
    client.post(f"/ethics/evaluations/{eid}/cancel")
    previous = thread_of(eid)
    assert previous.is_alive()

    assert retry(client, eid).status_code == 200
    assert status_of(client, eid)["status"] == "queued"  # 이전 실행이 끝나기를 기다린다
    gate.release(100)
    done = wait_until_done(client, eid)
    assert not previous.is_alive()
    assert done["status"] == "completed" and len(rows_of(eid)) == 1


def test_paused_run_restarts_with_changed_settings(client, monkeypatch):
    gate = Gate(monkeypatch)
    eid = start(client, limit=3)
    wait_until(lambda: gate.started == 1, "first call in flight")
    assert client.post(f"/ethics/evaluations/{eid}/pause").status_code == 200
    previous = thread_of(eid)

    res = retry(client, eid, change={"max_workers": 2, "model": {"timeout_s": 300}})
    assert res.status_code == 200, res.text
    assert res.json()["status"] == "queued" and res.json()["paused_at"] is None
    gate.release()  # 이전 실행의 열린 요청이 돌아와도 저장하지 않는다
    previous.join(TIMEOUT)
    assert not previous.is_alive()
    gate.release(100)
    done = wait_until_done(client, eid)
    assert done["status"] == "completed"
    doc = stored(eid)
    assert doc["request"]["max_workers"] == 2 and doc["request"]["model"]["timeout_s"] == 300
    assert doc["restarts"][0]["from_status"] == "paused" and doc["restarts"][0]["restart_step"] == "baseline"
    assert len(rows_of(eid)) == 1


def test_config_endpoint_has_no_keys(client, broken_url):
    eid = start_with(client, {**MOCK_MODEL, "url": BROKEN_URL, "api_key": "sk-secret"},
                     role_models={"judge": {"source": "custom", "model": {"name": "j", "url": "mock://j", "api_key": "sk-j"}}})
    wait_until_done(client, eid)
    res = client.get(f"/ethics/evaluations/{eid}/config")
    assert res.status_code == 200
    body = res.json()
    assert body["model"]["url"] == BROKEN_URL and body["max_workers"] == 1
    assert body["role_models"]["judge"]["source"] == "custom"
    assert "sk-" not in res.text
    assert set(body["resumable_fields"]) == {"model.url", "model.timeout_s", "max_workers"}
    assert client.get("/ethics/evaluations/ev-nope/config").status_code == 404


def test_retry_rejections(client, broken_url, monkeypatch):
    done = start_with(client, MOCK_MODEL)
    assert wait_until_done(client, done)["status"] == "completed"
    assert retry(client, done).status_code == 409  # 완료

    eid = failed_run(client)
    bad = retry(client, eid, change={"generation_config": {"temperature": 5}})
    assert bad.status_code == 422
    bad = retry(client, eid, change={"model": {"name": None}})
    assert bad.status_code == 422
    skip = retry(client, eid, skip_module=True, change={"model": {"name": "other"}})
    assert skip.status_code == 409 and "건너뛸 수 없습니다" in skip.json()["detail"]
    assert stored(eid)["status"] == "failed" and "restarts" not in stored(eid)  # 거절하면 아무것도 바꾸지 않는다

    monkeypatch.setattr(evaluation_module, "rows_of", lambda _eid: [{"row_id": "r1"}])
    rows = retry(client, eid, change={"model": {"name": "other"}})
    assert rows.status_code == 409 and "리더보드" in rows.json()["detail"]
    assert retry(client, eid, change={"model": {"url": "mock://luxia"}}).status_code == 200  # 연결 설정은 된다
    wait_until_done(client, eid)


def test_running_run_cannot_be_restarted(client, monkeypatch):
    gate = Gate(monkeypatch)
    eid = start(client, limit=3)
    wait_until(lambda: gate.started == 1, "first call in flight")
    assert retry(client, eid).status_code == 409
    gate.release(100)
    wait_until_done(client, eid)
