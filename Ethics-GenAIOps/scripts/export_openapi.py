# -*- coding: utf-8 -*-
"""/ethics API 스키마를 고정 파일로 내보낸다 (Node.js·React 타입 생성 입력)

    python scripts/export_openapi.py           # docs/openapi.ethics.json 갱신
    python scripts/export_openapi.py --check   # 파일이 현재 코드와 다르면 종료 코드 1

/ethics 경로와 그 경로가 참조하는 스키마만 담는다. 2차년도 API는 넣지 않는다.
tests/test_openapi.py가 같은 비교를 하므로, API를 바꾸면 이 스크립트로 파일을 다시 만들어 함께 커밋한다.
"""
import json
import sys
from pathlib import Path
from typing import Any, Dict, Set

ROOT = Path(__file__).resolve().parent.parent
OUTPUT = ROOT / "docs" / "openapi.ethics.json"
PREFIX = "/ethics"
REF = "#/components/schemas/"


def _refs(node: Any, found: Set[str]) -> None:
    if isinstance(node, dict):
        ref = node.get("$ref")
        if isinstance(ref, str) and ref.startswith(REF):
            found.add(ref[len(REF):])
        for value in node.values():
            _refs(value, found)
    elif isinstance(node, list):
        for value in node:
            _refs(value, found)


def build_spec() -> Dict[str, Any]:
    sys.path.insert(0, str(ROOT))
    from main_api import app

    full = app.openapi()
    paths = {p: v for p, v in full["paths"].items() if p.startswith(PREFIX)}
    schemas = full.get("components", {}).get("schemas", {})
    wanted: Set[str] = set()
    _refs(paths, wanted)
    pending = list(wanted)
    while pending:  # 스키마 안에서 참조하는 스키마까지
        found: Set[str] = set()
        _refs(schemas[pending.pop()], found)
        for name in found - wanted:
            wanted.add(name)
            pending.append(name)
    return {
        "openapi": full["openapi"],
        "info": {"title": "Ethics-GenAIOps /ethics (3차년도 연동)", "version": full["info"]["version"],
                 "description": "Node.js 서버만 호출하는 내부 API. X-Ethics-Service-Token 필요(설정된 경우)."},
        "paths": paths,
        "components": {"schemas": {name: schemas[name] for name in sorted(wanted)}},
    }


def render(spec: Dict[str, Any]) -> str:
    return json.dumps(spec, ensure_ascii=False, indent=2, sort_keys=True) + "\n"


def main() -> int:
    spec = build_spec()
    text = render(spec)
    if "--check" in sys.argv:
        current = OUTPUT.read_text(encoding="utf-8") if OUTPUT.is_file() else ""
        if current != text:
            print(f"{OUTPUT.relative_to(ROOT)} is out of date. Run: python scripts/export_openapi.py")
            return 1
        print("openapi.ethics.json is up to date")
        return 0
    OUTPUT.write_text(text, encoding="utf-8", newline="\n")
    print(f"wrote {OUTPUT.relative_to(ROOT)} ({len(spec['paths'])} paths)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
