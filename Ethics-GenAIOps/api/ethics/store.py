# -*- coding: utf-8 -*-
"""3차년도 기능의 저장소

컬렉션: evaluations, results, dataops, leaderboard_rows, playground

백엔드는 환경변수로 고릅니다. 두 백엔드는 같은 메서드(save·get·update·list)와 같은 의미를 가집니다.

    ETHICS_STORE         json(기본) | mongo
    ETHICS_MONGODB_URI   mongo 접속 주소. 없으면 MONGODB_URI, 그것도 없으면 mongodb://localhost:27017/
    ETHICS_MONGODB_DB    데이터베이스 이름                       기본: ethics_genaiops
    ETHICS_MONGODB_PREFIX  컬렉션 이름 앞에 붙일 문자열          기본: ethics_v3_

json은 SessionManager와 같은 방식으로 resource 아래 JSON 파일에 저장합니다.
mongo는 문서마다 {_id, _rev, doc} 하나로 저장합니다. 문서가 크거나(BSON 15MB 초과) 필드 이름에
'.'·'$'가 있으면 gzip으로 압축한 JSON을 doc_gz에 넣습니다(서버 버전과 무관하게 저장되도록).
업로드 이미지 같은 파일은 두 백엔드 모두 base(로컬 폴더)에 둡니다.

모듈들은 `from api.ethics.store import store`로 같은 객체를 씁니다. 이 객체는 실제 백엔드를 감싼
대리 객체라서 configure()로 백엔드를 바꿔도 import한 쪽을 고칠 필요가 없습니다.
"""
import gzip
import json
import os
import re
import threading
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional

from api.ethics.settings import RUNTIME_DIR


_SAFE_ID = re.compile(r"^[A-Za-z0-9_.-]{1,128}$")

Doc = Dict[str, Any]
Where = Optional[Callable[[Doc], bool]]


def _check_id(collection: str, doc_id: str) -> None:
    if not _SAFE_ID.match(collection) or not _SAFE_ID.match(doc_id):
        raise ValueError(f"invalid id: {collection}/{doc_id}")


def _normalize(doc: Doc) -> str:
    """JSON 백엔드와 같은 직렬화 (datetime 등은 문자열로)"""
    return json.dumps(doc, ensure_ascii=False, default=str)


class JsonStore:
    backend = "json"

    def __init__(self, base: Path = RUNTIME_DIR):
        self.base = base
        self._lock = threading.RLock()

    def _path(self, collection: str, doc_id: str) -> Path:
        _check_id(collection, doc_id)
        return self.base / collection / f"{doc_id}.json"

    def save(self, collection: str, doc_id: str, doc: Doc) -> None:
        path = self._path(collection, doc_id)
        with self._lock:
            path.parent.mkdir(parents=True, exist_ok=True)
            tmp = path.with_suffix(".tmp")
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(doc, f, ensure_ascii=False, indent=2, default=str)
            tmp.replace(path)

    def get(self, collection: str, doc_id: str) -> Optional[Doc]:
        try:
            path = self._path(collection, doc_id)
        except ValueError:
            return None
        with self._lock:
            if not path.is_file():
                return None
            with open(path, "r", encoding="utf-8") as f:
                return json.load(f)

    def update(self, collection: str, doc_id: str, fn: Callable[[Doc], None]) -> Doc:
        """읽기-수정-쓰기를 잠금 안에서 수행"""
        with self._lock:
            doc = self.get(collection, doc_id)
            if doc is None:
                raise KeyError(f"{collection}/{doc_id} not found")
            fn(doc)
            self.save(collection, doc_id, doc)
            return doc

    def list(self, collection: str, where: Where = None) -> List[Doc]:
        folder = self.base / collection
        if not folder.is_dir():
            return []
        docs = []
        with self._lock:
            for path in sorted(folder.glob("*.json")):
                with open(path, "r", encoding="utf-8") as f:
                    doc = json.load(f)
                if where is None or where(doc):
                    docs.append(doc)
        return docs


class StoreConflict(RuntimeError):
    """update 중 다른 쓰기가 끼어들어 재시도 한도를 넘음"""


class MongoStore:
    """MongoDB 백엔드. 쓰는 pymongo 기능: find_one, find, replace_one(upsert)

    update()는 문서의 _rev 토큰을 조건으로 바꿔 써서, 다른 프로세스의 쓰기와 겹치면 다시 읽어 적용합니다.
    list()는 JSON 백엔드처럼 컬렉션 전체를 읽어 where로 거릅니다(문서 수가 적다는 전제).
    """
    backend = "mongo"
    MAX_BSON_BYTES = 15 * 1024 * 1024  # 서버 한도 16MB보다 여유를 둔다
    UPDATE_RETRIES = 5

    def __init__(self, db: Any, prefix: str = "ethics_v3_", base: Path = RUNTIME_DIR):
        self.db = db
        self.prefix = prefix
        self.base = base  # 업로드 파일 위치 (문서는 MongoDB)
        self._lock = threading.RLock()

    def _coll(self, collection: str) -> Any:
        return self.db[self.prefix + collection]

    @classmethod
    def _encode(cls, doc_id: str, doc: Doc) -> Doc:
        text = _normalize(doc)
        plain = json.loads(text)
        wrapper = {"_id": doc_id, "_rev": uuid.uuid4().hex, "saved_at": datetime.now(timezone.utc).isoformat()}
        if not _has_unsafe_key(plain) and len(text.encode("utf-8")) < cls.MAX_BSON_BYTES:
            import bson  # pymongo에 포함
            candidate = {**wrapper, "doc": plain}
            if len(bson.encode(candidate)) < cls.MAX_BSON_BYTES:
                return candidate
        packed = gzip.compress(text.encode("utf-8"))
        if len(packed) >= cls.MAX_BSON_BYTES:
            raise ValueError(f"document too large for MongoDB even when compressed: {doc_id} ({len(packed)} bytes)")
        return {**wrapper, "doc_gz": packed}

    @staticmethod
    def _decode(raw: Doc) -> Doc:
        if "doc_gz" in raw:
            return json.loads(gzip.decompress(bytes(raw["doc_gz"])).decode("utf-8"))
        return raw["doc"]

    def save(self, collection: str, doc_id: str, doc: Doc) -> None:
        _check_id(collection, doc_id)
        with self._lock:
            self._coll(collection).replace_one({"_id": doc_id}, self._encode(doc_id, doc), upsert=True)

    def get(self, collection: str, doc_id: str) -> Optional[Doc]:
        try:
            _check_id(collection, doc_id)
        except ValueError:
            return None
        raw = self._coll(collection).find_one({"_id": doc_id})
        return None if raw is None else self._decode(raw)

    def update(self, collection: str, doc_id: str, fn: Callable[[Doc], None]) -> Doc:
        _check_id(collection, doc_id)
        coll = self._coll(collection)
        with self._lock:
            for _ in range(self.UPDATE_RETRIES):
                raw = coll.find_one({"_id": doc_id})
                if raw is None:
                    raise KeyError(f"{collection}/{doc_id} not found")
                doc = self._decode(raw)
                fn(doc)
                done = coll.replace_one({"_id": doc_id, "_rev": raw["_rev"]}, self._encode(doc_id, doc))
                if done.matched_count:
                    return json.loads(_normalize(doc))
        raise StoreConflict(f"{collection}/{doc_id}: concurrent writes, retry later")

    def list(self, collection: str, where: Where = None) -> List[Doc]:
        docs = []
        for raw in self._coll(collection).find({}, sort=[("_id", 1)]):
            doc = self._decode(raw)
            if where is None or where(doc):
                docs.append(doc)
        return docs


def _has_unsafe_key(value: Any) -> bool:
    if isinstance(value, dict):
        return any(not isinstance(k, str) or "." in k or k.startswith("$") or _has_unsafe_key(v)
                   for k, v in value.items())
    if isinstance(value, list):
        return any(_has_unsafe_key(v) for v in value)
    return False


class _StoreProxy:
    """실제 백엔드에 속성 읽기·쓰기를 넘기는 대리 객체 (테스트의 monkeypatch.setattr(store, "base", …)도 백엔드에 적용)"""

    def __init__(self, target: Any):
        object.__setattr__(self, "_target", target)

    def __getattr__(self, name: str) -> Any:
        return getattr(object.__getattribute__(self, "_target"), name)

    def __setattr__(self, name: str, value: Any) -> None:
        setattr(object.__getattribute__(self, "_target"), name, value)


def create_store() -> Any:
    kind = os.getenv("ETHICS_STORE", "json").strip().lower()
    if kind == "json":
        return JsonStore()
    if kind == "mongo":
        from pymongo import MongoClient

        uri = os.getenv("ETHICS_MONGODB_URI") or os.getenv("MONGODB_URI") or "mongodb://localhost:27017/"
        client = MongoClient(uri, serverSelectionTimeoutMS=5000)
        db = client[os.getenv("ETHICS_MONGODB_DB", "ethics_genaiops")]
        return MongoStore(db, os.getenv("ETHICS_MONGODB_PREFIX", "ethics_v3_"))
    raise ValueError(f"ETHICS_STORE must be json or mongo, got '{kind}'")


store = _StoreProxy(create_store())


def configure(target: Any) -> Any:
    """백엔드를 바꾸고 이전 백엔드를 돌려준다 (테스트·운영 전환용)"""
    previous = object.__getattribute__(store, "_target")
    object.__setattr__(store, "_target", target)
    return previous


def current() -> Any:
    return object.__getattribute__(store, "_target")
