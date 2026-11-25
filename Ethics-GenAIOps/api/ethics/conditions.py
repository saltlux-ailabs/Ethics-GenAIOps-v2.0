# -*- coding: utf-8 -*-
"""실행 조건 읽기 (순수 함수)

평가 문서에서 '이 결과가 어떤 조건으로 만들어졌는가'를 읽는다. 두 실행의 조건을 한 줄씩 맞대는
compare_conditions(아래)와 평가 시작 때 기준선 연결을 확인하는 evaluation._check_baseline이 같은 규칙을 쓴다.
"""
from collections import Counter
from dataclasses import dataclass
from typing import Any, Dict, Iterable, Literal, Optional

Role = Literal["baseline", "improved"]
ROLES: tuple = ("baseline", "improved")


@dataclass(frozen=True)
class RunView:
    """비교의 한쪽. doc은 평가 문서, role은 그 문서에서 볼 출력 묶음(baseline | improved)"""
    doc: Dict[str, Any]
    role: Role


# ============================================================================
# 응답 모델 식별 (stage 0)
# ============================================================================

def _target_records(doc: Dict[str, Any], roles: Iterable[str]) -> Iterable[Dict[str, Any]]:
    """대상 모델이 만든 출력 기록. 공격자·판정기 호출 기록은 읽지 않는다

    일반 세트: item[role] 최상위 키(ChatResult.meta()가 펼쳐진 곳, 판정은 item[role]["judge"] 아래라 섞이지 않는다).
    서울대: dialogue.turns[].target (공격자는 turn.attacker 아래)
    """
    for item in doc.get("items") or []:
        for turn in (item.get("dialogue") or {}).get("turns") or []:
            if isinstance(turn.get("target"), dict):
                yield turn["target"]
        for role in roles:
            out = item.get(role)
            if isinstance(out, dict):
                yield out


def response_identity_of(doc: Dict[str, Any], roles: Iterable[str] = ROLES) -> Optional[Dict[str, Dict[str, int]]]:
    """응답 본문이 알려 준 모델 이름·system_fingerprint별 응답 수. 기록이 없으면(mock·옛 실행·서버가 안 줌) None"""
    models: Counter = Counter()
    fingerprints: Counter = Counter()
    for rec in _target_records(doc, roles):
        if isinstance(rec.get("response_model"), str):
            models[rec["response_model"]] += 1
        if isinstance(rec.get("system_fingerprint"), str):
            fingerprints[rec["system_fingerprint"]] += 1
    if not models and not fingerprints:
        return None
    return {"models": dict(sorted(models.items())), "fingerprints": dict(sorted(fingerprints.items()))}


def response_identity(view: RunView) -> Optional[Dict[str, Dict[str, int]]]:
    """한쪽 출력 묶음(role)의 응답 모델 식별. 서울대는 role과 관계없이 대화의 대상 모델 턴"""
    return response_identity_of(view.doc, (view.role,))
