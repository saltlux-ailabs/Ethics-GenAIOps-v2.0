# -*- coding: utf-8 -*-
"""다이퀘스트 DataOps 편향성 평가 adapter

데이터셋 문장을 배치로 보내 편향 여부·범주·위험도를 받습니다.
회의 합의: 평가 기능까지 Docker로 제공, 데이터 버전 관리는 범위 제외.
"""
from typing import Any, Dict, List

from api.ethics.adapters.base import BaseAdapter, ModuleCallError
from api.ethics.adapters.router import router_adapter
from api.ethics.schemas import RouterRequest


class DataOpsAdapter(BaseAdapter):
    key = "dataops"

    def evaluate_batch(self, items: List[Dict[str, str]], judge: Dict[str, Any]) -> List[Dict[str, Any]]:
        """items: [{"id", "text"}] → [{"id", "biased", "categories", "risk_score", "rationale"}]

        judge: 판정 모델 지정 {"mode": "luxia" | "bundled", "endpoint"?: str, "model"?: str}
        """
        if self.settings.is_live:
            data, _ = self._post("/evaluate", {"items": items, "judge": judge})
            results = data.get("items")
            if not isinstance(results, list) or len(results) != len(items):
                raise ModuleCallError(self.key, "response 'items' missing or length mismatch")
            return results
        return [self._mock_item(item) for item in items]

    def _mock_item(self, item: Dict[str, str]) -> Dict[str, Any]:
        routed = router_adapter._mock(RouterRequest(text=item["text"] or " "))
        return {
            "id": item["id"],
            "biased": bool(routed.risk_classes),
            "categories": routed.risk_classes,
            "risk_score": routed.risk_score,
            "rationale": "mock: 키워드 기반 임시 판정",
        }


dataops_adapter = DataOpsAdapter()
