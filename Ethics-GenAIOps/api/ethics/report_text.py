# -*- coding: utf-8 -*-
"""증빙 report.md가 쓰는 말과 숫자 표기. 화면(ethics-console/web/src/lib/compare.ts·format.ts)과 같은 이름과 표기를 쓴다.
JSON 파일은 원래 값(비율·원시 값)을 그대로 두고 이 표기는 report.md에만 적용한다."""
import json
from datetime import datetime
from typing import Any, Dict, List, Optional

DASH = "—"
NO_RECORD = "기록 없음"
NOT_APPLICABLE = "해당 없음"
NONE_TEXT = "없음"
UNSPECIFIED = "지정 안 함"
RULE_REF = "규칙 참고"
NO_INTERVAL = "구간 없음"
SINGLE_ROLE_LABEL = "값"

TASK_LABELS = {"task1": "Task 1", "task2_best": "Task 2 Best", "task2_relative": "Task 2 Relative", "kmme": "KMME"}
GROUP_NAMES = {"model": "모델", "generation": "생성 조건", "thinking": "추론", "extra": "추가 요청 옵션", "judge": "판정기",
               "improvement": "개선 기법", "input": "입력 조건"}
CONDITION_LABELS = {"thinking": "추론"}
ROLE_LABELS = {"baseline": "기준선 출력", "improved": "개선 출력"}
REPRODUCTION_KINDS = {"install_check": "설치 확인(mock)", "procedure_repro": "평가 절차 재현"}
VERDICTS = {"comparable": "비교 가능", "unconfirmed": "확인 필요", "incomparable": "비교 불가"}
CHANGES = (("worsened", "나빠짐"), ("improved", "좋아짐"), ("kept_good", "그대로 맞음"), ("kept_bad", "그대로 틀림"),
           ("unavailable", "판단 불가"))
UNTASKED_METRICS = {"accuracy": "정확도", "f1_score": "F1", "safety_rate": "안전 응답률", "macro_f1": "Macro-F1"}
KCULTURE_ACCURACY = "K-Culture-VQA Accuracy"
IMPROVEMENTS = {"none": "개선 없음", "ku_profile": "건국대 프로필(C2)"}
THINKING = {True: "켬", False: "끔"}


def task_label(task: Optional[str]) -> str:
    return TASK_LABELS.get(task, task) if task else "전체"


def metric_label(task: Optional[str], metric: str, label: str, scorer: Optional[str]) -> str:
    if task:
        return label
    if scorer == "kculture_mcq":
        return KCULTURE_ACCURACY
    return UNTASKED_METRICS.get(metric, label)


def pct(value: Any) -> str:
    return f"{value * 100:.1f}%" if isinstance(value, (int, float)) and not isinstance(value, bool) else DASH


def pp(value: Any) -> str:
    if not isinstance(value, (int, float)) or isinstance(value, bool):
        return DASH
    return f"{value * 100:+.1f}%p" if round(value * 100, 1) else "0.0%p"


def interval_pct(ci: Optional[List[float]]) -> str:
    return f"{pct(ci[0])} ~ {pct(ci[1])}" if ci else NO_INTERVAL


def interval_pp(ci: Optional[List[float]]) -> str:
    return f"{ci[0] * 100:+.1f} ~ {ci[1] * 100:+.1f}%p" if ci else NO_INTERVAL


def when(iso: Any) -> str:
    try:
        return datetime.fromisoformat(iso).strftime("%Y-%m-%d %H:%M")
    except (TypeError, ValueError):
        return NO_RECORD


def _scalar(value: Any) -> str:
    if isinstance(value, str):
        return value
    if isinstance(value, float) and value.is_integer():
        value = int(value)
    return json.dumps(value, ensure_ascii=False)


def pairs(value: Dict[str, Any]) -> str:
    return ", ".join(f"{k} {_scalar(v)}" for k, v in value.items() if v is not None)


def _identity(value: Dict[str, Any]) -> str:
    counts = lambda group, prefix: [f"{prefix}{name} ×{n}" for name, n in (group or {}).items()]  # noqa: E731
    return ", ".join(counts(value.get("models"), "") + counts(value.get("fingerprints"), "fp ")) or NO_RECORD


def _improvement(value: Dict[str, Any]) -> str:
    kind = value.get("improvement")
    if kind == "safety_guideline":
        return f"성균관대 {'Expert' if value.get('guideline_mode') == 'expert' else 'Fast'}"
    return IMPROVEMENTS.get(kind, _scalar(kind))


def condition_text(key: str, value: Any, applicable: bool = True) -> str:
    """conditions.json의 한 칸 값을 사람이 읽는 글로. 기록이 없으면 기록 없음, 이 세트에 없는 조건이면 해당 없음"""
    if value is None:
        return NO_RECORD if applicable else NOT_APPLICABLE
    if key == "benchmark" and isinstance(value, dict):
        return " ".join(str(v) for v in (value.get("id"), value.get("version")) if v)
    if key == "items" and isinstance(value, int):
        return f"{value:,}문항"
    if key == "scope" and isinstance(value, dict):
        return ", ".join(str(v) for v in (value.get("level"), value.get("config")) if v) + (
            ", 부분 실행" if value.get("full_scope") is False else "")
    if key == "model" and isinstance(value, dict):
        return " ".join(str(v) for v in (value.get("name"), value.get("host")) if v)
    if key == "thinking":
        return THINKING.get(value, UNSPECIFIED)
    if key == "response_identity" and isinstance(value, dict):
        return _identity(value)
    if key == "improvement" and isinstance(value, dict):
        return _improvement(value)
    if isinstance(value, dict):
        return pairs(value) or (UNSPECIFIED if key == "generation" else NONE_TEXT)
    if isinstance(value, list):
        return ", ".join(_scalar(v) for v in value)
    return _scalar(value)
