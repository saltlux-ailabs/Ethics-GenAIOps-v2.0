# -*- coding: utf-8 -*-
"""기관 모듈 adapter 공통 기반

adapter는 플랫폼 공통 규격(api.ethics.schemas) ↔ 기관 API 규격 변환을 담당합니다.
- mock 모드: 네트워크 없이 결정적인 결과를 돌려줌 (화면·흐름 연결용, module.mode="mock" 표시)
- live 모드: ETHICS_<MODULE>_URL 로 POST. 기관 규격이 확정되면 _to_remote / _from_remote만 수정
"""
import time
from typing import Any, Dict, Optional

import requests

from api.ethics.schemas import ModuleInfo
from api.ethics.settings import ModuleSettings, get_module_settings


class ModuleCallError(RuntimeError):
    """기관 모듈 호출 실패 (화면에서 단계 실패로 표시)"""

    def __init__(self, module_key: str, message: str):
        super().__init__(f"[{module_key}] {message}")
        self.module_key = module_key


class BaseAdapter:
    """기관 모듈 adapter 기반 클래스"""

    key: str = ""

    @property
    def settings(self) -> ModuleSettings:
        # 매 호출 시 환경변수를 다시 읽어 재기동 없이 mock↔live 전환 가능
        return get_module_settings(self.key)

    def module_info(self, latency_ms: Optional[float] = None,
                    version: Optional[str] = None) -> ModuleInfo:
        s = self.settings
        mode = s.mode if (s.mode != "live" or s.url) else "mock"
        return ModuleInfo(key=s.key, name=s.name, org=s.org, mode=mode,
                          version=version, latency_ms=latency_ms)

    def settings_error(self) -> Optional[str]:
        """평가를 시작하면 안 되는 설정 문제(없으면 None). live인데 URL이 없으면 mock으로 몰래 바꾸지 않고 막는다"""
        try:
            s = self.settings
        except ValueError as e:
            return str(e)
        if s.mode == "live" and not s.url:
            prefix = f"ETHICS_{s.key.upper()}"
            return f"{prefix}_MODE=live인데 {prefix}_URL이 없습니다 ({s.org} {s.name} 서버 설정)"
        return None

    def describe(self) -> Dict[str, Any]:
        """연동 상태 (GET /ethics/modules)"""
        s = self.settings
        return {
            "key": s.key,
            "name": s.name,
            "org": s.org,
            "mode": s.mode,
            "configured": s.mode != "live" or bool(s.url),
            "url": s.url if s.mode == "live" else None,
        }

    def _headers(self) -> Dict[str, str]:
        headers = {"Content-Type": "application/json"}
        api_key = self.settings.api_key
        if api_key:
            headers["Authorization"] = f"Bearer {api_key}"
        return headers

    def _post(self, path: str, body: Dict[str, Any],
              base_url: Optional[str] = None) -> tuple[Dict[str, Any], float]:
        """live endpoint 호출 → (응답 JSON, 지연시간 ms). base_url이 없으면 ETHICS_<MODULE>_URL 사용"""
        return self._request("POST", path, body, base_url)

    def _get(self, path: str, base_url: Optional[str] = None) -> tuple[Dict[str, Any], float]:
        return self._request("GET", path, None, base_url)

    def _request(self, method: str, path: str, body: Optional[Dict[str, Any]],
                 base_url: Optional[str]) -> tuple[Dict[str, Any], float]:
        s = self.settings
        root = base_url or s.url
        if not root:
            raise ModuleCallError(self.key, f"ETHICS_{self.key.upper()}_URL is not set")
        url = root.rstrip("/") + path
        started = time.perf_counter()
        try:
            if method == "GET":
                response = requests.get(url, headers=self._headers(), timeout=s.timeout)
            else:
                response = requests.post(url, json=body, headers=self._headers(), timeout=s.timeout)
            response.raise_for_status()
            data = response.json()
        except requests.exceptions.Timeout as e:
            raise ModuleCallError(self.key, f"timeout after {s.timeout}s") from e
        except requests.exceptions.HTTPError as e:
            raise ModuleCallError(self.key, f"request failed: {e}{_error_detail(e.response)}") from e
        except requests.exceptions.RequestException as e:
            raise ModuleCallError(self.key, f"request failed: {e}") from e
        except ValueError as e:
            raise ModuleCallError(self.key, f"invalid JSON response: {e}") from e
        return data, (time.perf_counter() - started) * 1000


def _error_detail(response: Any) -> str:
    """기관 서버가 돌려준 오류 내용(FastAPI detail 등). 없으면 빈 문자열"""
    try:
        detail = response.json().get("detail")
    except Exception:
        return ""
    return f" ({str(detail)[:300]})" if detail else ""
