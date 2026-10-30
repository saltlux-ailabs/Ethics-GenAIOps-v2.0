# -*- coding: utf-8 -*-
"""/ethics 서비스 간 인증과 요청자 정보

평가 엔진은 Node.js 서버만 부르는 내부 서비스입니다(요구사항 NF-01). 사용자 로그인·권한 판단은 Node.js가 하고,
엔진은 아래 두 헤더만 봅니다.

    X-Ethics-Service-Token  Node.js와 엔진이 나눠 가진 토큰. 환경변수 ETHICS_SERVICE_TOKEN과 같아야 함
    X-Ethics-Actor          Node.js가 확인한 사용자 ID. 평가 요청자·제출자·검토자로 기록 (선택)

ETHICS_SERVICE_TOKEN이 없으면 토큰 검사를 하지 않습니다(로컬 개발·테스트용). 운영에서는 반드시 설정합니다.
2차년도 API(/sessions, /benchmark, /full-evaluation)에는 적용하지 않습니다.
"""
import hmac
import os
import re
from typing import Optional

from fastapi import Header, HTTPException, status


TOKEN_HEADER = "X-Ethics-Service-Token"
ACTOR_HEADER = "X-Ethics-Actor"
_ACTOR = re.compile(r"^[A-Za-z0-9_.@+-]{1,128}$")


def service_token_required() -> bool:
    return bool(os.getenv("ETHICS_SERVICE_TOKEN"))


def require_service_token(token: Optional[str] = Header(None, alias=TOKEN_HEADER,
                                                         description="Node.js 서버와 공유한 서비스 토큰")) -> None:
    expected = os.getenv("ETHICS_SERVICE_TOKEN")
    if not expected:
        return
    if not token or not hmac.compare_digest(token.encode("utf-8"), expected.encode("utf-8")):
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="invalid service token")


def actor(value: Optional[str] = Header(None, alias=ACTOR_HEADER,
                                        description="Node.js가 확인한 사용자 ID (요청자·검토자 기록)")) -> Optional[str]:
    if value is None or value == "":
        return None
    if not _ACTOR.match(value):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=f"invalid {ACTOR_HEADER}")
    return value
