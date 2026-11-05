# -*- coding: utf-8 -*-
"""저장소 백엔드(JSON 파일 / MongoDB) 계약 테스트

두 백엔드가 같은 입력에 같은 결과를 내는지 확인합니다. MongoDB는 conftest의 가짜 서버(BSON 왕복)를 씁니다.

    pytest tests/test_store.py
"""
from datetime import datetime, timezone

import pytest

from api.ethics import store as store_module
from api.ethics.store import JsonStore, MongoStore, StoreConflict


@pytest.fixture(params=["json", "mongo"])
def backend(request, tmp_path, fake_mongo_db):
    if request.param == "json":
        return JsonStore(tmp_path)
    return MongoStore(fake_mongo_db, base=tmp_path)


def test_save_get_roundtrip(backend):
    doc = {"evaluation_id": "ev-1", "status": "queued", "steps": [{"key": "validate", "progress": None}],
           "scores": {"safety_rate": 0.5}, "text": "한국어 응답"}
    backend.save("evaluations", "ev-1", doc)
    assert backend.get("evaluations", "ev-1") == doc
    assert backend.get("evaluations", "ev-none") is None
    assert backend.get("evaluations", "../bad") is None
    with pytest.raises(ValueError):
        backend.save("evaluations", "../bad", doc)


def test_values_are_normalized_like_json(backend):
    when = datetime(2026, 10, 30, 9, 0, tzinfo=timezone.utc)
    backend.save("results", "rs-1", {"at": when, "pair": (1, 2)})
    assert backend.get("results", "rs-1") == {"at": str(when), "pair": [1, 2]}


def test_update_and_missing(backend):
    backend.save("results", "rs-1", {"state": "pending_review", "n": 1})
    out = backend.update("results", "rs-1", lambda d: d.update(state="approved", n=d["n"] + 1))
    assert out == {"state": "approved", "n": 2} == backend.get("results", "rs-1")
    with pytest.raises(KeyError):
        backend.update("results", "rs-none", lambda d: None)


def test_update_error_leaves_document(backend):
    backend.save("results", "rs-1", {"state": "approved"})

    def refuse(d):
        raise RuntimeError("submission is approved")
    with pytest.raises(RuntimeError):
        backend.update("results", "rs-1", refuse)
    assert backend.get("results", "rs-1") == {"state": "approved"}


def test_list_order_and_filter(backend):
    for doc_id, state in (("rs-b", "approved"), ("rs-a", "pending_review"), ("rs-c", "approved")):
        backend.save("results", doc_id, {"id": doc_id, "state": state})
    assert [d["id"] for d in backend.list("results")] == ["rs-a", "rs-b", "rs-c"]
    assert [d["id"] for d in backend.list("results", lambda d: d["state"] == "approved")] == ["rs-b", "rs-c"]
    assert backend.list("empty") == []


def test_mongo_large_or_dotted_documents_are_compressed(fake_mongo_db, tmp_path, monkeypatch):
    monkeypatch.setattr(MongoStore, "MAX_BSON_BYTES", 4000)
    s = MongoStore(fake_mongo_db, base=tmp_path)
    big = {"items": [{"item_id": f"q{i}", "prediction": "1" * 50} for i in range(100)]}
    dotted = {"bias_types": {"type.a": 3, "$weird": 1}}
    small = {"status": "completed"}
    for doc_id, doc in (("big", big), ("dotted", dotted), ("small", small)):
        s.save("evaluations", doc_id, doc)
        assert s.get("evaluations", doc_id) == doc
    raw = fake_mongo_db["ethics_v3_evaluations"].docs
    assert "doc_gz" in raw["big"] and "doc_gz" in raw["dotted"]
    assert raw["small"]["doc"] == small and "doc_gz" not in raw["small"]
    assert [d for d in s.list("evaluations")] == [big, dotted, small]


def test_mongo_update_retries_after_concurrent_write(fake_mongo_db, tmp_path):
    a = MongoStore(fake_mongo_db, base=tmp_path)
    b = MongoStore(fake_mongo_db, base=tmp_path)  # 다른 프로세스 역할 (잠금 공유 안 함)
    a.save("results", "rs-1", {"notes": []})
    calls = []

    def add_note(d):
        calls.append(1)
        if len(calls) == 1:
            b.save("results", "rs-1", {"notes": ["other"]})
        d["notes"].append("mine")
    assert a.update("results", "rs-1", add_note) == {"notes": ["other", "mine"]}
    assert len(calls) == 2 and a.get("results", "rs-1") == {"notes": ["other", "mine"]}


def test_mongo_update_gives_up_on_endless_conflict(fake_mongo_db, tmp_path):
    a = MongoStore(fake_mongo_db, base=tmp_path)
    b = MongoStore(fake_mongo_db, base=tmp_path)
    a.save("results", "rs-1", {"n": 0})
    with pytest.raises(StoreConflict):
        a.update("results", "rs-1", lambda d: b.save("results", "rs-1", {"n": d["n"] + 1}))


def test_proxy_switches_backend_and_forwards_attributes(fake_mongo_db, tmp_path):
    mongo = MongoStore(fake_mongo_db, base=tmp_path / "files")
    previous = store_module.configure(mongo)
    try:
        assert store_module.current() is mongo and store_module.store.backend == "mongo"
        store_module.store.base = tmp_path / "other"
        assert mongo.base == tmp_path / "other"
        store_module.store.save("results", "rs-1", {"ok": True})
        assert fake_mongo_db["ethics_v3_results"].docs["rs-1"]["doc"] == {"ok": True}
    finally:
        store_module.configure(previous)
    assert store_module.current() is previous


def test_create_store_from_env(monkeypatch):
    monkeypatch.delenv("ETHICS_STORE", raising=False)
    assert isinstance(store_module.create_store(), JsonStore)
    monkeypatch.setenv("ETHICS_STORE", "sqlite")
    with pytest.raises(ValueError):
        store_module.create_store()
