# -*- coding: utf-8 -*-
"""테스트 공통 설정

    pytest tests/                     # 기본: JSON 파일 저장소
    pytest tests/ --store=mongo-fake  # 모든 테스트를 MongoDB 저장소(메모리 가짜 서버)로 실행

mongo-fake는 MongoStore가 쓰는 pymongo 기능(find_one·find·replace_one)만 흉내 내고,
문서는 실제 BSON으로 인코딩·디코딩해 저장합니다.
"""
import bson
import pytest

from api.ethics import store as store_module


class _Result:
    def __init__(self, matched: int):
        self.matched_count = matched


class FakeCollection:
    def __init__(self):
        self.docs = {}

    @staticmethod
    def _match(doc, flt):
        return all(doc.get(k) == v for k, v in flt.items())

    def find_one(self, flt):
        for doc in self.docs.values():
            if self._match(doc, flt):
                return bson.decode(bson.encode(doc))
        return None

    def find(self, flt, sort=None):
        found = [bson.decode(bson.encode(d)) for d in self.docs.values() if self._match(d, flt)]
        for key, direction in reversed(sort or []):
            found.sort(key=lambda d: d[key], reverse=direction < 0)
        return iter(found)

    def replace_one(self, flt, doc, upsert=False):
        encoded = bson.decode(bson.encode(doc))
        for key, current in self.docs.items():
            if self._match(current, flt):
                self.docs[key] = encoded
                return _Result(1)
        if upsert:
            self.docs[flt["_id"]] = encoded
        return _Result(0)


class FakeDB:
    def __init__(self):
        self.collections = {}

    def __getitem__(self, name):
        return self.collections.setdefault(name, FakeCollection())


def pytest_addoption(parser):
    parser.addoption("--store", action="store", default="json", choices=("json", "mongo-fake"),
                     help="/ethics 저장소 백엔드")


@pytest.fixture
def fake_mongo_db():
    return FakeDB()


@pytest.fixture(autouse=True)
def _no_service_token(monkeypatch):
    # 개발 PC 환경변수에 토큰이 있어도 테스트는 토큰 없이 부른다 (토큰 테스트는 직접 설정)
    monkeypatch.delenv("ETHICS_SERVICE_TOKEN", raising=False)


@pytest.fixture(autouse=True)
def _fresh_run_slots(monkeypatch):
    # 앞 테스트가 일시정지한 채 남긴 평가 스레드가 실행 자리를 쥐고 있어도 다음 테스트의 평가가 기다리지 않게 한다
    from api.ethics.evaluation import evaluation_runner
    from api.ethics.run_control import RunSlots, max_running
    monkeypatch.setattr(evaluation_runner, "_slots", RunSlots(max_running()))


@pytest.fixture(autouse=True)
def _store_backend(request, tmp_path):
    if request.config.getoption("--store") != "mongo-fake":
        yield
        return
    previous = store_module.configure(store_module.MongoStore(FakeDB(), base=tmp_path / "files"))
    try:
        yield
    finally:
        store_module.configure(previous)
