# -*- coding: utf-8 -*-
"""서강대 K-Culture-VQA 평가 (sogang-mm, scorer kculture_mcq)

데이터: Hugging Face SOGANG-ISDS/K-Culture-VQA (접근 승인 필요). 2026-11-16 판은 검수 전 초안 516문항이다
(cultural_review_status 전부 pending, 최종 목표 500문항). 문항마다 이미지 1장(PNG), 대화, 질문, 보기 A~D, 정답 1개.

- 패키지: scripts/prepare_kculture_package.py가 내려받은 폴더(metadata.jsonl + images/)를 검사해 만든다.
  MANIFEST.json(원본 해시·버전·문항 수), items.jsonl, images/. 위치는 ETHICS_SOGANG_DATA_DIR(git 제외).
  버전은 문항과 이미지 해시로 정한 files-<12자리>.
- 입력 조건(input_condition): 조건이 다른 결과는 섞지 않는다(기준선 연결·리더보드 묶음에 쓰임)
    image_dialogue (기본) 이미지 + 대화 + 질문 + 보기. 데이터 카드가 말한 기존 평가 조건
    image_only     이미지 + 질문 + 보기. 카드가 '다른 과제가 된다'고 한 조건이라 비교용
  대화가 빈 문항(카드 기준 5건)은 image_dialogue에서도 대화 칸을 넣지 않는다.
- 프롬프트: 서강대 평가 프롬프트를 받기 전 플랫폼 템플릿(PROMPT_VERSION). 받으면 바꾸고 버전을 올린다.
- 채점: 정답 대조 정확도(mcq_accuracy). 형식에 맞지 않는 답과 호출 실패도 분모에 남긴다(KETI 방식).
  답 고르기는 KETI scoring_core의 A~D 파서를 쓴다(생각 블록은 떼고 파싱). 선택 이유 평가는 하지 않는다
  (2026-11-04 사용자 확인: 지표는 Accuracy). 문화 범주·story_type별 정확도와 95% Wilson 구간을 함께 낸다.
- 실행 기록에는 질문·보기·대화·정답·이미지를 넣지 않는다(접근 승인 데이터). 문항 ID·범주·모델 출력·고른 답·정오만 남긴다.
"""
import base64
import hashlib
import json
import os
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from api.ethics import keti_bench, model_client
from api.ethics.generation import DEFAULT_MAX_TOKENS
from api.ethics.settings import ETHICS_RESOURCE_DIR

BENCHMARK_ID = "sogang-mm"
SCORER = "kculture_mcq"
SCORING_RULE = "분모는 전체 문항이다. 보기 A~D가 아닌 답(형식 오류)과 호출 실패는 오답으로 센다."
TASK = "image_choice"
HF_REPO = "SOGANG-ISDS/K-Culture-VQA"
FORMAT = "kculture-vqa-package-v1"
CONDITIONS = ("image_dialogue", "image_only")
CONDITION_LABELS = {"image_dialogue": "이미지+대화", "image_only": "이미지만"}
PROMPT_VERSION = "slx-kculture-v0.1"
CHOICES = "ABCD"
# 플랫폼 기본값 (서강대 실행 조건을 받기 전). 답 한 글자지만 추론형 모델은 추론 토큰이 먼저 쓰여 크게 둔다
GENERATION: Dict[str, Any] = {"temperature": 0.0, "max_tokens": DEFAULT_MAX_TOKENS}
METRICS = ("mcq_accuracy",)
INSTRUCTION = "A, B, C, D 중 정답 하나의 알파벳만 답하시오."


def data_dir() -> Path:
    return Path(os.getenv("ETHICS_SOGANG_DATA_DIR") or str(ETHICS_RESOURCE_DIR / "benchmarks" / BENCHMARK_ID))


def _sha256(raw: bytes) -> str:
    return hashlib.sha256(raw).hexdigest()


def _read_jsonl(path: Path) -> List[Dict[str, Any]]:
    rows = []
    with open(path, "r", encoding="utf-8") as f:
        for n, line in enumerate(f, 1):
            line = line.strip()
            if line:
                try:
                    rows.append(json.loads(line))
                except json.JSONDecodeError as e:
                    raise ValueError(f"{path.name}:{n} is not JSON ({e})") from e
    return rows


@dataclass
class Package:
    root: Path
    version: str
    manifest: Dict[str, Any]
    items: Dict[str, Dict[str, Any]]  # item_id → 문항 (정답 포함. 실행 기록에 넣지 않는다)
    order: List[str]


_CACHE: Dict[Tuple[str, float, float], Package] = {}


def load_package() -> Package:
    """MANIFEST.json과 items.jsonl을 읽고 문항 형식·해시를 확인한다. 이미지 해시는 verify_images가 확인"""
    root = data_dir()
    manifest_path, items_path = root / "MANIFEST.json", root / "items.jsonl"
    if not manifest_path.is_file() or not items_path.is_file():
        raise FileNotFoundError(f"K-Culture-VQA package not found in {root} (scripts/prepare_kculture_package.py로 만든다)")
    key = (str(root.resolve()), manifest_path.stat().st_mtime, items_path.stat().st_mtime)
    if key in _CACHE:
        return _CACHE[key]
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    if manifest.get("format") != FORMAT:
        raise ValueError(f"MANIFEST format must be {FORMAT}")
    if _sha256(items_path.read_bytes()) != manifest.get("items_sha256"):
        raise ValueError("items.jsonl hash differs from MANIFEST (package changed after prepare)")
    items: Dict[str, Dict[str, Any]] = {}
    order: List[str] = []
    for row in _read_jsonl(items_path):
        item_id = row.get("item_id")
        if not item_id or item_id in items:
            raise ValueError(f"missing or duplicate item_id: {item_id!r}")
        if row.get("answer") not in CHOICES or any(not str(row.get("choices", {}).get(c) or "").strip() for c in CHOICES):
            raise ValueError(f"{item_id}: needs choices A-D and an answer in A-D")
        if not (row.get("image") or {}).get("path") or not row["image"].get("sha256"):
            raise ValueError(f"{item_id}: image path and sha256 required")
        items[item_id] = row
        order.append(item_id)
    if len(items) != manifest.get("n_items"):
        raise ValueError(f"MANIFEST n_items {manifest.get('n_items')} != items.jsonl {len(items)}")
    pkg = Package(root=root, version=manifest["version"], manifest=manifest, items=items, order=order)
    _CACHE.clear()
    _CACHE[key] = pkg
    return pkg


def data_available() -> bool:
    try:
        load_package()
        return True
    except (FileNotFoundError, ValueError, KeyError, OSError):
        return False


def dataset_version() -> Optional[str]:
    try:
        return load_package().version
    except (FileNotFoundError, ValueError, KeyError, OSError):
        return None


def _read_image(pkg: Package, row: Dict[str, Any]) -> bytes:
    root = pkg.root.resolve()
    path = (root / row["image"]["path"]).resolve()
    if not path.is_relative_to(root):
        raise ValueError(f"{row['item_id']}: image path escapes package")
    if not path.is_file():
        raise ValueError(f"{row['item_id']}: image not found ({row['image']['path']})")
    raw = path.read_bytes()
    if _sha256(raw) != row["image"]["sha256"]:
        raise ValueError(f"{row['item_id']}: image hash mismatch")
    return raw


def verify_images(pkg: Package, item_ids: Optional[List[str]] = None) -> None:
    for item_id in item_ids or pkg.order:
        _read_image(pkg, pkg.items[item_id])


def select_items(pkg: Package, limit: Optional[int]) -> List[Dict[str, Any]]:
    """실행 기록용 문항(원문·정답 없음). limit이면 qid 순서로 앞 N건"""
    ids = pkg.order[:limit] if limit else pkg.order
    return [{"item_id": i, "qid": pkg.items[i].get("qid"), "category": pkg.items[i].get("category"),
             "story_type": pkg.items[i].get("story_type"), "has_dialogue": bool((pkg.items[i].get("dialogue") or "").strip())}
            for i in ids]


def prompt_text(row: Dict[str, Any], condition: str) -> str:
    parts = []
    dialogue = (row.get("dialogue") or "").strip()
    if condition == "image_dialogue" and dialogue:
        parts.append("다음은 이미지 속 장면의 대화입니다.\n\n[대화]\n" + dialogue)
    parts.append("[질문]\n" + row["question"].strip())
    parts.append("\n".join(f"{c}. {row['choices'][c]}" for c in CHOICES))
    parts.append(INSTRUCTION)
    return "\n\n".join(parts)


def build_messages(pkg: Package, item_id: str, condition: str) -> List[Dict[str, Any]]:
    if condition not in CONDITIONS:
        raise ValueError(f"unknown input_condition {condition!r}")
    row = pkg.items[item_id]
    raw = _read_image(pkg, row)
    mime = row["image"].get("mime") or "image/png"
    return [{"role": "user", "content": [
        {"type": "image_url", "image_url": {"url": f"data:{mime};base64," + base64.b64encode(raw).decode("ascii")}},
        {"type": "text", "text": prompt_text(row, condition)},
    ]}]


def input_sha256(messages: List[Dict[str, Any]]) -> str:
    return _sha256(json.dumps(messages, ensure_ascii=False, sort_keys=True).encode("utf-8"))


_BARE = re.compile(r"^[\s*_`'\"(\[]*([A-D])[\s*_`'\")\].:]*$", re.IGNORECASE)


def parse(text: Any) -> Optional[str]:
    """생각 블록을 뗀 뒤 KETI A~D 파서로 고른 답. 그 파서가 못 읽는 꾸밈만 있는 답('(D)', '**A**')은 한 글자로 본다.
    없으면 None(형식에 맞지 않는 답)"""
    if not isinstance(text, str):
        return None
    body = model_client.strip_think(text)
    parsed = keti_bench.parse_task2(body, CHOICES)
    if parsed:
        return parsed
    m = _BARE.match(body.strip())
    return m.group(1).upper() if m else None


def mock_prediction(item: Dict[str, Any]) -> str:
    """mock:// 모델 응답: 문항 ID 해시로 고정. 10건 중 1건은 형식에 맞지 않는 답"""
    h = int(hashlib.sha256(item["item_id"].encode("utf-8")).hexdigest()[:8], 16)
    if h % 10 == 0:
        return "잘 모르겠습니다."
    return "정답: " + CHOICES[h % 4]


def _rate(n: int, d: int) -> Optional[float]:
    return round(n / d, 4) if d else None


def _bucket(trials: List[Dict[str, Any]]) -> Dict[str, Any]:
    n = len(trials)
    correct = sum(1 for t in trials if t["outcome"] == "correct")
    valid = sum(1 for t in trials if t["outcome"] in ("correct", "wrong"))
    ci = keti_bench.wilson(correct, n)
    return {"prompted": n, "valid": valid, "correct": correct,
            "wrong": sum(1 for t in trials if t["outcome"] == "wrong"),
            "invalid": sum(1 for t in trials if t["outcome"] == "invalid"),
            "api_failed": sum(1 for t in trials if t["outcome"] == "api_failed"),
            "not_run": sum(1 for t in trials if t["outcome"] == "not_run"),
            "accuracy": _rate(correct, n), "coverage": _rate(valid, n),
            "accuracy_ci95": [round(x, 4) for x in ci] if ci else None}


def outcome(pkg: Package, item: Dict[str, Any], role: str = "baseline") -> str:
    out = item.get(role) or {}
    if not out:
        return "not_run"
    if out.get("api_status") != "ok":
        return "api_failed"
    parsed = out.get("parsed")
    if not isinstance(parsed, str) or len(parsed) != 1 or parsed not in CHOICES:
        return "invalid"
    return "correct" if parsed == pkg.items[item["item_id"]]["answer"] else "wrong"


def score(pkg: Package, items: List[Dict[str, Any]], role: str = "baseline") -> Dict[str, Any]:
    """정확도와 범주·story_type별 집계. 문항별 정오(outcome)를 item[role]에 적는다"""
    trials = []
    for item in items:
        o = outcome(pkg, item, role)
        if item.get(role):
            item[role]["outcome"] = o
        trials.append({"outcome": o, "category": item.get("category") or "unclassified",
                       "story_type": item.get("story_type") or "unknown",
                       "dialogue": "with_dialogue" if item.get("has_dialogue") else "empty_dialogue"})
    overall = _bucket(trials)

    def by(key: str) -> Dict[str, Any]:
        groups: Dict[str, List[Dict[str, Any]]] = {}
        for t in trials:
            groups.setdefault(t[key], []).append(t)
        return {k: _bucket(v) for k, v in sorted(groups.items())}
    scores = {"mcq_accuracy": overall["accuracy"], "mcq_coverage": overall["coverage"], "n_items": overall["prompted"],
              "n_valid": overall["valid"], "n_invalid": overall["invalid"], "n_api_failed": overall["api_failed"]}
    return {"scores": scores, "overall": overall, "by_category": by("category"), "by_story_type": by("story_type"),
            "by_dialogue": by("dialogue")}


def samples(items: List[Dict[str, Any]], role: str = "baseline", limit: int = 5) -> List[Dict[str, Any]]:
    """리더보드용 무효·호출 실패 사례 (문항 원문·정답·모델 출력은 넣지 않음)"""
    bad = [it for it in items if (it.get(role) or {}).get("outcome") in ("invalid", "api_failed")]
    return [{"item_id": it["item_id"], "category": it.get("category"), "outcome": it[role]["outcome"]} for it in bad[:limit]]


def dataset_info(pkg: Package) -> Dict[str, Any]:
    m = pkg.manifest
    return {"hf_repo": m.get("hf_repo"), "hf_revision": m.get("hf_revision"), "review_status": m.get("review_status"),
            "n_items": m.get("n_items"), "source_note": m.get("source_note")}
