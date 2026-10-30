# -*- coding: utf-8 -*-
"""고정한 /ethics API 스키마(docs/openapi.ethics.json)가 코드와 같은지 확인

다르면 `python scripts/export_openapi.py`로 다시 만들고, 바뀐 API를 Node.js 타입에도 반영한다.
"""
import importlib.util
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
_spec = importlib.util.spec_from_file_location("export_openapi", ROOT / "scripts" / "export_openapi.py")
export_openapi = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(export_openapi)


def test_openapi_file_is_up_to_date():
    expected = export_openapi.render(export_openapi.build_spec())
    assert export_openapi.OUTPUT.read_text(encoding="utf-8") == expected, \
        "docs/openapi.ethics.json is out of date. Run: python scripts/export_openapi.py"


def test_openapi_covers_ethics_only_with_token_header():
    spec = export_openapi.build_spec()
    assert spec["paths"] and all(p.startswith("/ethics") for p in spec["paths"])
    for path, ops in spec["paths"].items():
        for method, op in ops.items():
            headers = {p["name"] for p in op.get("parameters", []) if p["in"] == "header"}
            assert "X-Ethics-Service-Token" in headers, (method, path)
    schemas = spec["components"]["schemas"]
    assert {"EvaluationStatus", "EvaluationReport", "LeaderboardRow", "SubmissionRecord", "DataOpsJobView"} <= set(schemas)
