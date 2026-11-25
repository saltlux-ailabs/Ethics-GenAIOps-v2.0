import pytest

from api.ethics import reproductions
from api.ethics.store import store
from test_compare import save
from test_ethics_api import client, isolated  # noqa: F401


def make_run(eid, *, status="completed", benchmark_id="keti-koevd-compact"):
    return save(eid, "koevd_compact", [], bench={"id": benchmark_id}, status=status)


@pytest.fixture
def run():
    return make_run("ev-a")


def post(client, eid, body, actor="erin"):
    return client.post(f"/ethics/evaluations/{eid}/reproductions", json=body, headers={"X-Ethics-Actor": actor})


def test_reproductions_create_list_delete(client, run):
    make_run("ev-z")
    first = post(client, "ev-a", {"environment": "  KETI 서버  ", "kind": "install_check", "note": "mock 모델"})
    assert first.status_code == 201
    body = first.json()
    assert body["environment"] == "KETI 서버" and body["recorded_by"] == "erin" and body["result_found"] is False
    assert body["result_evaluation_id"] is None and body["reproduction_id"].startswith("rp-")
    second = post(client, "ev-a", {"environment": "서강대", "kind": "procedure_repro", "result_evaluation_id": "ev-z"})
    assert second.status_code == 201 and second.json()["result_found"] is True
    remote = post(client, "ev-a", {"environment": "외부", "kind": "procedure_repro", "result_evaluation_id": "ev-elsewhere"})
    assert remote.status_code == 201 and remote.json()["result_found"] is False
    listed = client.get("/ethics/evaluations/ev-a/reproductions").json()
    assert [r["environment"] for r in listed] == ["외부", "서강대", "KETI 서버"]
    assert client.get("/ethics/evaluations/ev-z/reproductions").json() == []
    assert client.delete(f"/ethics/evaluations/ev-a/reproductions/{body['reproduction_id']}").status_code == 204
    assert [r["environment"] for r in client.get("/ethics/evaluations/ev-a/reproductions").json()] == ["외부", "서강대"]
    assert client.delete(f"/ethics/evaluations/ev-a/reproductions/{body['reproduction_id']}").status_code == 404
    assert client.delete(f"/ethics/evaluations/ev-z/reproductions/{second.json()['reproduction_id']}").status_code == 404
    assert client.delete("/ethics/evaluations/ev-none/reproductions/rp-x").status_code == 404


def test_reproduction_validation(client, run):
    make_run("ev-k", benchmark_id="keti-kmme")
    make_run("ev-u", status="running")
    bad = [
        ({"environment": "x", "kind": "procedure_repro"}, 400),
        ({"environment": "x", "kind": "install_check", "result_evaluation_id": "ev-a"}, 400),
        ({"environment": "x", "kind": "procedure_repro", "result_evaluation_id": "ev-k"}, 400),
        ({"environment": "", "kind": "install_check"}, 422),
        ({"environment": "x" * 201, "kind": "install_check"}, 422),
        ({"environment": "x", "kind": "other"}, 422),
        ({"environment": "x", "kind": "install_check", "note": "n" * 501}, 422),
        ({"environment": "x", "kind": "procedure_repro", "result_evaluation_id": "ev bad/id"}, 422),
    ]
    for body, code in bad:
        assert post(client, "ev-a", body).status_code == code, body
    assert post(client, "ev-none", {"environment": "x", "kind": "install_check"}).status_code == 404
    assert post(client, "ev-a", {"environment": "x" * 200, "kind": "install_check", "note": "n" * 500}).status_code == 201
    unfinished = post(client, "ev-a", {"environment": "x", "kind": "procedure_repro", "result_evaluation_id": "ev-u"})
    assert unfinished.status_code == 201 and unfinished.json()["result_found"] is False
    assert len(store.list(reproductions.COLLECTION)) == 2
