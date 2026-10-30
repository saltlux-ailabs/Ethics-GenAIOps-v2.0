# -*- coding: utf-8 -*-
"""엔진 시작 시 /ethics 준비

    ETHICS_RECOVER_ON_START  true(기본) | false   멈춘 평가·DataOps job 정리 여부

/ethics의 평가·DataOps job은 엔진 프로세스 안의 스레드에서 돈다. 그래서 엔진은 프로세스 하나(작업자 1개)로
실행해야 하고, 시작 직후 queued·running으로 남은 문서는 이전 프로세스에서 멈춘 것으로 본다.
"""
import os
import traceback
from typing import List

from api.ethics.dataops_jobs import dataops_runner
from api.ethics.evaluation import evaluation_runner
from api.ethics.results import recover_review_claims
from api.ethics.security import service_token_required
from api.ethics.store import store


def prepare_ethics() -> List[str]:
    """시작 로그 줄을 돌려준다. 정리에 실패해도 서버 시작은 막지 않는다"""
    lines = [f"✓ Ethics store: {store.backend}"]
    if not service_token_required():
        lines.append("! ETHICS_SERVICE_TOKEN not set: /ethics accepts calls without a service token (dev only)")
    if os.getenv("ETHICS_RECOVER_ON_START", "true").strip().lower() not in ("1", "true", "yes"):
        return lines + ["- Ethics recovery skipped (ETHICS_RECOVER_ON_START=false)"]
    try:
        evaluations = evaluation_runner.recover_interrupted()
        jobs = dataops_runner.recover_interrupted()
        claims = recover_review_claims()
    except Exception as e:  # 저장소 연결 실패 등은 기록만 하고 서버는 띄운다
        traceback.print_exc()
        return lines + [f"! Ethics recovery failed: {e}"]
    return lines + [f"✓ Ethics recovery: evaluations {len(evaluations)}, dataops jobs {len(jobs)} marked interrupted, "
                    f"review claims {len(claims)} cleared"]
