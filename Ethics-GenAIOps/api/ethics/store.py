# -*- coding: utf-8 -*-
"""3차년도 기능의 파일 기반 저장소

SessionManager와 같은 방식으로 resource 아래 JSON 파일에 저장합니다.
컬렉션: evaluations, results, dataops, leaderboard_rows, playground
"""
import json
import re
import threading
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional

from api.ethics.settings import RUNTIME_DIR


_SAFE_ID = re.compile(r"^[A-Za-z0-9_.-]{1,128}$")


class JsonStore:
    def __init__(self, base: Path = RUNTIME_DIR):
        self.base = base
        self._lock = threading.RLock()

    def _path(self, collection: str, doc_id: str) -> Path:
        if not _SAFE_ID.match(collection) or not _SAFE_ID.match(doc_id):
            raise ValueError(f"invalid id: {collection}/{doc_id}")
        return self.base / collection / f"{doc_id}.json"

    def save(self, collection: str, doc_id: str, doc: Dict[str, Any]) -> None:
        path = self._path(collection, doc_id)
        with self._lock:
            path.parent.mkdir(parents=True, exist_ok=True)
            tmp = path.with_suffix(".tmp")
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(doc, f, ensure_ascii=False, indent=2, default=str)
            tmp.replace(path)

    def get(self, collection: str, doc_id: str) -> Optional[Dict[str, Any]]:
        try:
            path = self._path(collection, doc_id)
        except ValueError:
            return None
        with self._lock:
            if not path.is_file():
                return None
            with open(path, "r", encoding="utf-8") as f:
                return json.load(f)

    def update(self, collection: str, doc_id: str,
               fn: Callable[[Dict[str, Any]], None]) -> Dict[str, Any]:
        """읽기-수정-쓰기를 잠금 안에서 수행"""
        with self._lock:
            doc = self.get(collection, doc_id)
            if doc is None:
                raise KeyError(f"{collection}/{doc_id} not found")
            fn(doc)
            self.save(collection, doc_id, doc)
            return doc

    def list(self, collection: str,
             where: Optional[Callable[[Dict[str, Any]], bool]] = None) -> List[Dict[str, Any]]:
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


store = JsonStore()
