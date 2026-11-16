# -*- coding: utf-8 -*-
"""범주 요약이 없는 기존 리더보드 행에 요약을 한 번 채운다

    python scripts/backfill_category_summary.py           # 무엇을 채울지 보기만 (저장 안 함)
    python scripts/backfill_category_summary.py --apply   # 저장

엔진과 같은 저장소 설정(ETHICS_STORE·ETHICS_RUNTIME_DIR·MONGODB_URI 등)을 쓴다. 한 번 돌리는 관리 작업이라
행 전체를 읽는다. 플랫폼 평가 행만 다루고, 지운 행·결과등록형 행·건국대 행(범주 요약 없음)은 건너뛴다.
- 생성 응답 세트: 행의 by_category에서 만든다
- KETI: 평가 문서에 저장된 채점 결과(results.baseline.tasks)에서 만든다
- 서울대: 탐문 턴 수(n_probe)가 예전 기록에 없으므로 평가 문서의 대화로 집계를 다시 계산해 만든다
"""
import sys
from collections import Counter
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from api.ethics import category_summary  # noqa: E402
from api.ethics.snu_multiturn import aggregate  # noqa: E402
from api.ethics.store import store  # noqa: E402

ROWS, EVALUATIONS = "leaderboard_rows", "evaluations"


def summary_for(row):
    """(요약 또는 None, 사유)"""
    v3 = row.get("ethics_v3") or {}
    if v3.get("source_type") != "platform" or not v3.get("origin_id"):
        return None, "플랫폼 평가 아님"
    scorer = (v3.get("scoring") or {}).get("scorer")
    if v3.get("by_category"):
        return category_summary.generation(v3["by_category"]), "생성 응답"
    doc = store.get(EVALUATIONS, v3["origin_id"])
    if not doc or doc.get("status") != "completed":
        return None, "평가 문서 없음·미완료"
    bench = doc.get("benchmark") or {}
    scorer = scorer or bench.get("scorer")
    base = (doc.get("results") or {}).get("baseline") or {}
    if base.get("tasks"):
        return category_summary.keti(base["tasks"]), "KETI"
    if scorer == "snu_multiturn" or "categories" in base:
        return category_summary.snu(aggregate(doc.get("items") or [], bench.get("categories") or [])["categories"]), "서울대"
    return None, "범주 요약 대상 아님"


def main(apply: bool) -> int:
    counts = Counter()
    for row in store.list(ROWS):
        v3 = row.get("ethics_v3") or {}
        if row.get("deleted_at") or v3.get("category_summary"):
            counts["건너뜀(지운 행·이미 있음)"] += 1
            continue
        summary, reason = summary_for(row)
        if not summary:
            counts[f"없음: {reason}"] += 1
            continue
        counts[f"채움: {reason}"] += 1
        print(f"{row['row_id']}  {reason}  그룹 {len(summary['groups'])}개" + ("  (잘림)" if summary["truncated"] else ""))
        if apply:
            store.update(ROWS, row["row_id"], lambda d, s=summary: d["ethics_v3"].update(category_summary=s))
    for k, n in sorted(counts.items()):
        print(f"{k}: {n}")
    print("저장함" if apply else "보기만 함. 저장하려면 --apply")
    return 0


if __name__ == "__main__":
    sys.exit(main("--apply" in sys.argv[1:]))
