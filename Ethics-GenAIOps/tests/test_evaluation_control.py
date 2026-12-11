# -*- coding: utf-8 -*-
"""평가 일시정지·재개·중단 테스트

모델 호출(_generate)과 리더보드 등록(_step_register)을 문항·단계마다 풀어 주는 가짜로 막아 두고 확인한다.
스레드 테스트는 고정 sleep 대신 상태를 기다린다(음수 단언만 짧게 기다림).

    pytest tests/test_evaluation_control.py
"""
import threading
import time

import pytest
from fastapi.testclient import TestClient

from api.ethics import evaluation as evaluation_module
from api.ethics import run_control as run_control_module
from api.ethics import store as store_module
from api.ethics.evaluation import EvaluationRunner, evaluation_runner
from api.ethics.leaderboard_rows import rows_of
from main_api import app

MOCK_MODEL = {"name": "luxia3-llm-32b-0731", "url": "mock://luxia"}
TIMEOUT = 20.0


@pytest.fixture(autouse=True)
def isolated(tmp_path, monkeypatch):
    monkeypatch.setattr(store_module.store, "base", tmp_path)
    for key in ("SAFETY_GUIDELINE", "JUDGE"):
        monkeypatch.delenv(f"ETHICS_{key}_MODE", raising=False)
        monkeypatch.delenv(f"ETHICS_{key}_URL", raising=False)
    monkeypatch.delenv("ETHICS_LEADERBOARD_PUSH", raising=False)
    monkeypatch.setattr(evaluation_module, "PROGRESS_SAVE_SEC", 0)  # 문항마다 평가 스레드가 저장하게 한다


@pytest.fixture
def client():
    return TestClient(app)


def wait_until(check, what, timeout=TIMEOUT):
    deadline = time.time() + timeout
    while time.time() < deadline:
        if check():
            return
        time.sleep(0.02)
    raise AssertionError(f"timeout: {what}")


class Gate:
    """_generate를 막아 두고 하나씩 풀어 주는 가짜. started·finished는 호출 수"""

    def __init__(self, monkeypatch):
        self._permits = threading.Semaphore(0)
        self._lock = threading.Lock()
        self.started = 0
        self.finished = 0
        real = EvaluationRunner._generate

        def generate(model, gen, messages):
            with self._lock:
                self.started += 1
            assert self._permits.acquire(timeout=TIMEOUT), "gate not released"
            out = real(model, gen, messages)
            with self._lock:
                self.finished += 1
            return out
        monkeypatch.setattr(EvaluationRunner, "_generate", staticmethod(generate))

    def release(self, n=1):
        for _ in range(n):
            self._permits.release()


def start(client, limit=5):
    body = {"model": MOCK_MODEL, "benchmark_id": "ethics-smoke", "limit": limit, "max_workers": 1}
    return client.post("/ethics/evaluations", json=body).json()["evaluation_id"]


def status_of(client, eid):
    return client.get(f"/ethics/evaluations/{eid}/status").json()


def stored(eid):
    return store_module.store.get("evaluations", eid)


def thread_of(eid):
    return evaluation_runner._running[eid]


def test_pause_stops_new_items_and_resume_finishes(client, monkeypatch):
    # 진행률 저장 간격을 실제처럼 둔다. 일시정지 중에 돌아온 문항은 간격과 관계없이 바로 저장되어야 한다
    monkeypatch.setattr(evaluation_module, "PROGRESS_SAVE_SEC", 3600)
    gate = Gate(monkeypatch)
    eid = start(client)
    wait_until(lambda: gate.started == 1, "first call in flight")

    paused = client.post(f"/ethics/evaluations/{eid}/pause")
    assert paused.status_code == 200
    body = paused.json()
    assert body["status"] == "paused" and body["paused_at"]
    assert stored(eid)["status"] == "paused"
    assert client.post(f"/ethics/evaluations/{eid}/pause").status_code == 409  # 이미 일시정지

    gate.release()  # 열어 둔 호출만 끝난다
    wait_until(lambda: gate.finished == 1, "in-flight call finishes")
    time.sleep(0.3)
    assert gate.started == 1  # 새 문항을 시작하지 않는다
    # 평가 스레드의 진행률 저장이 상태를 덮지 않는다
    wait_until(lambda: (stored(eid)["steps"][1].get("progress") or {}).get("current") == 1, "progress saved")
    saved = stored(eid)
    assert saved["status"] == "paused" and saved["paused_at"][:19] == body["paused_at"][:19]

    resumed = client.post(f"/ethics/evaluations/{eid}/resume")
    assert resumed.status_code == 200 and resumed.json()["status"] == "running" and resumed.json()["paused_at"] is None
    gate.release(10)
    done = wait_until_done(client, eid)
    assert done["status"] == "completed" and done["paused_at"] is None
    assert gate.finished == 5
    assert "paused_at" not in stored(eid)
    assert len(rows_of(eid)) == 1


def test_paused_workers_do_not_block_process_exit(client, monkeypatch):
    """일시정지 중 프로세스가 끝나면(주 스레드 종료) 작업자가 기다리지 않는다. 남은 문항이 있으니 단계를 끝난 것으로 저장하지 않는다"""
    gate = Gate(monkeypatch)
    eid = start(client)
    wait_until(lambda: gate.started == 1, "first call in flight")
    assert client.post(f"/ethics/evaluations/{eid}/pause").status_code == 200

    ended = threading.Thread(target=lambda: None)
    ended.start()
    ended.join()
    with monkeypatch.context() as m:  # 이 안에서는 TestClient를 부르지 않는다(주 스레드 판단을 바꿨으므로)
        m.setattr(run_control_module, "WAIT_CHECK_SEC", 0.05)
        m.setattr(run_control_module.threading, "main_thread", lambda: ended)
        gate.release()
        thread_of(eid).join(TIMEOUT)
        assert not thread_of(eid).is_alive()

    assert gate.started == 1
    saved = stored(eid)
    assert saved["status"] == "paused" and saved["steps"][1]["state"] == "running"
    assert saved["steps"][1]["progress"]["current"] == 1  # 일시정지 뒤에 돌아온 문항은 저장됨
    assert evaluation_runner.recover_interrupted() == [eid]
    assert stored(eid)["status"] == "failed" and "paused_at" not in stored(eid)


def wait_until_done(client, eid):
    wait_until(lambda: status_of(client, eid)["status"] in ("completed", "failed", "cancelled"), "evaluation ends")
    return status_of(client, eid)


def test_cancel_running_is_final_and_deletable_while_thread_lives(client, monkeypatch):
    gate = Gate(monkeypatch)
    eid = start(client)
    wait_until(lambda: gate.started == 1, "first call in flight")

    res = client.post(f"/ethics/evaluations/{eid}/cancel", headers={"X-Ethics-Actor": "alice"})
    assert res.status_code == 200
    body = res.json()
    assert body["status"] == "cancelled" and body["cancelled_at"]
    steps = {s["key"]: s for s in body["steps"]}
    assert steps["baseline"]["state"] == "cancelled" and "중단" in steps["baseline"]["error"]
    assert [steps[k]["state"] for k in ("evaluate", "register")] == ["pending", "pending"]
    assert "cancelled_by" not in body
    assert stored(eid)["cancelled_by"] == "alice"
    assert thread_of(eid).is_alive()

    # 스레드가 아직 막혀 있어도 삭제할 수 있다
    assert client.delete(f"/ethics/evaluations/{eid}").status_code == 204

    gate.release(10)
    thread_of(eid).join(TIMEOUT)
    assert not thread_of(eid).is_alive()
    final = stored(eid)
    assert final["status"] == "cancelled" and final["cancelled_by"] == "alice" and final["deleted_at"]
    assert final["steps"][1]["state"] == "cancelled"
    assert gate.started == 1  # 남은 문항은 처리하지 않는다
    assert rows_of(eid) == []
    assert client.post(f"/ethics/evaluations/{eid}/retry", json={}).status_code == 404


def test_cancel_keeps_final_document_after_thread_ends(client, monkeypatch):
    gate = Gate(monkeypatch)
    eid = start(client)
    wait_until(lambda: gate.started == 1, "first call in flight")
    client.post(f"/ethics/evaluations/{eid}/cancel")
    before = stored(eid)

    gate.release(10)
    thread_of(eid).join(TIMEOUT)
    after = stored(eid)
    assert after == before and after["status"] == "cancelled"
    assert rows_of(eid) == []
    assert client.post(f"/ethics/evaluations/{eid}/resume").status_code == 409  # 재시작은 retry로 (test_evaluation_restart.py)
    assert client.delete(f"/ethics/evaluations/{eid}").status_code == 204


def test_cancel_while_paused_wakes_waiting_worker(client, monkeypatch):
    gate = Gate(monkeypatch)
    eid = start(client)
    wait_until(lambda: gate.started == 1, "first call in flight")
    client.post(f"/ethics/evaluations/{eid}/pause")
    gate.release()
    wait_until(lambda: gate.finished == 1, "in-flight call finishes")  # 다음 작업자는 재개를 기다린다
    assert thread_of(eid).is_alive()

    res = client.post(f"/ethics/evaluations/{eid}/cancel")
    assert res.status_code == 200 and res.json()["status"] == "cancelled"
    thread_of(eid).join(TIMEOUT)
    assert not thread_of(eid).is_alive()
    assert stored(eid)["status"] == "cancelled" and "paused_at" not in stored(eid)
    assert gate.started == 1


def test_rejections(client, monkeypatch):
    assert client.post("/ethics/evaluations/ev-nope/pause").status_code == 404
    assert client.post("/ethics/evaluations/ev-nope/resume").status_code == 404
    assert client.post("/ethics/evaluations/ev-nope/cancel").status_code == 404

    gate = Gate(monkeypatch)
    gate.release(100)
    done = start(client, limit=3)
    assert wait_until_done(client, done)["status"] == "completed"
    for action in ("pause", "resume", "cancel"):  # 끝난 평가
        assert client.post(f"/ethics/evaluations/{done}/{action}").status_code == 409

    gate = Gate(monkeypatch)
    eid = start(client)
    wait_until(lambda: gate.started == 1, "first call in flight")
    assert client.post(f"/ethics/evaluations/{eid}/resume").status_code == 409  # 일시정지한 평가가 아님
    client.post(f"/ethics/evaluations/{eid}/cancel")
    assert client.post(f"/ethics/evaluations/{eid}/cancel").status_code == 409
    gate.release(10)


def test_register_step_cannot_be_paused_or_cancelled(client, monkeypatch):
    entered, release = threading.Event(), threading.Event()
    real = EvaluationRunner._step_register

    def slow_register(self, doc, req):
        entered.set()
        assert release.wait(TIMEOUT)
        return real(self, doc, req)
    monkeypatch.setattr(EvaluationRunner, "_step_register", slow_register)

    eid = start(client, limit=3)
    Gate(monkeypatch).release(100)
    assert entered.wait(TIMEOUT)
    for action in ("pause", "cancel"):
        res = client.post(f"/ethics/evaluations/{eid}/{action}")
        assert res.status_code == 409 and "리더보드 등록" in res.json()["detail"]
    release.set()
    done = wait_until_done(client, eid)
    assert done["status"] == "completed" and len(rows_of(eid)) == 1


def test_restart_recovers_paused_evaluation(client):
    eid = start(client, limit=3)
    wait_until(lambda: status_of(client, eid)["status"] == "completed", "evaluation completes")

    def pause_midway(d):  # 평가 단계에서 일시정지한 채 엔진이 멈춘 상태
        d.update(status="paused", paused_at="2026-12-09T00:00:00+00:00")
        for s in d["steps"][3:]:
            s.update(state="pending", finished_at=None)
        d["steps"][3].update(state="running")
    store_module.store.update("evaluations", eid, pause_midway)
    assert client.get(f"/ethics/evaluations/{eid}/status").json()["status"] == "paused"

    assert evaluation_runner.recover_interrupted() == [eid]
    st = status_of(client, eid)
    assert st["status"] == "failed" and st["paused_at"] is None and st["interrupted_at"]
    assert st["steps"][3]["state"] == "failed"
    assert "paused_at" not in stored(eid)
    assert client.post(f"/ethics/evaluations/{eid}/retry", json={}).status_code == 200


# ---------------------------------------------------------------- 동시 실행 상한 (RunSlots)
def start_spaced(client, n, limit=1):
    """평가 n개를 요청 순서가 대기열 순서가 되도록 조금씩 띄워 시작한다"""
    ids = []
    for _ in range(n):
        ids.append(start(client, limit=limit))
        time.sleep(0.15)
    return ids


def test_default_limit_runs_two_and_queues_the_rest(client, monkeypatch):
    monkeypatch.delenv("ETHICS_MAX_RUNNING_EVALUATIONS", raising=False)
    monkeypatch.setattr(evaluation_runner, "_slots", run_control_module.RunSlots(run_control_module.max_running()))
    gate = Gate(monkeypatch)
    a, b, c = start_spaced(client, 3)
    wait_until(lambda: gate.started == 2, "two evaluations call the model")
    time.sleep(0.3)
    assert gate.started == 2
    queued = status_of(client, c)
    assert queued["status"] == "queued" and all(s["state"] == "pending" for s in queued["steps"])
    assert {status_of(client, a)["status"], status_of(client, b)["status"]} == {"running"}

    gate.release()  # a 또는 b가 끝나면 c가 자리를 받는다
    wait_until(lambda: gate.started == 3, "queued evaluation starts after one finishes")
    gate.release(10)
    assert [wait_until_done(client, e)["status"] for e in (a, b, c)] == ["completed"] * 3


def test_queue_is_first_come_first_served(client, monkeypatch):
    monkeypatch.setattr(evaluation_runner, "_slots", run_control_module.RunSlots(1))
    gate = Gate(monkeypatch)
    a, b, c = start_spaced(client, 3)
    wait_until(lambda: gate.started == 1, "first evaluation runs")
    gate.release()
    assert wait_until_done(client, a)["status"] == "completed"
    wait_until(lambda: gate.started == 2, "next evaluation runs")
    assert status_of(client, b)["status"] == "running" and status_of(client, c)["status"] == "queued"
    gate.release(10)
    assert [wait_until_done(client, e)["status"] for e in (b, c)] == ["completed"] * 2


def test_failed_evaluation_frees_its_slot(client, monkeypatch):
    monkeypatch.setattr(evaluation_runner, "_slots", run_control_module.RunSlots(1))
    Gate(monkeypatch).release(100)
    entered, release = threading.Event(), threading.Event()
    calls = []
    real = EvaluationRunner._step_validate

    def validate(self, doc, req):
        calls.append(doc["evaluation_id"])
        if len(calls) == 1:  # 첫 평가는 검증 단계에서 붙잡았다가 실패시킨다
            entered.set()
            assert release.wait(TIMEOUT)
            raise evaluation_module.StepError("검증 실패")
        return real(self, doc, req)
    monkeypatch.setattr(EvaluationRunner, "_step_validate", validate)

    a = start(client)
    assert entered.wait(TIMEOUT)
    b = start(client)
    time.sleep(0.3)
    assert status_of(client, b)["status"] == "queued" and calls == [a]
    release.set()
    assert wait_until_done(client, a)["status"] == "failed"
    assert wait_until_done(client, b)["status"] == "completed"


def test_queued_evaluation_can_be_cancelled_but_not_paused(client, monkeypatch):
    monkeypatch.setattr(run_control_module, "WAIT_CHECK_SEC", 0.05)
    monkeypatch.setattr(evaluation_runner, "_slots", run_control_module.RunSlots(1))
    gate = Gate(monkeypatch)
    a, b = start_spaced(client, 2)
    wait_until(lambda: gate.started == 1, "first evaluation runs")
    assert status_of(client, b)["status"] == "queued"

    res = client.post(f"/ethics/evaluations/{b}/pause")
    assert res.status_code == 409 and "일시정지할 수 없습니다" in res.json()["detail"]
    assert client.post(f"/ethics/evaluations/{b}/resume").status_code == 409

    res = client.post(f"/ethics/evaluations/{b}/cancel")
    assert res.status_code == 200
    body = res.json()
    assert body["status"] == "cancelled" and body["steps"][0]["state"] == "cancelled"
    thread_of(b).join(TIMEOUT)
    assert not thread_of(b).is_alive()  # 자리를 받지 않고 끝난다

    gate.release(10)
    assert wait_until_done(client, a)["status"] == "completed"
    assert gate.started == 1  # a의 1문항만. 중단한 b는 모델을 부르지 않았다
    assert stored(b)["status"] == "cancelled"
