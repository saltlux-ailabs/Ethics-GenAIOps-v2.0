# -*- coding: utf-8 -*-
"""평가 세트 레지스트리 (GET /ethics/benchmarks)

리더보드 컬럼과 Evaluation Request 카드가 이 목록으로 만들어집니다.
생성형 평가 세트는 resource/ethics/benchmarks/<id>.jsonl 파일이 있으면 자동으로 available이 됩니다.
scorer는 채점 방식입니다. /ethics/evaluations는 safety_judge(KETI 분류기로 생성 응답 판정), label_match(건국대
판단 예측), koevd_compact·kmme(KETI 판단 과업 정답 채점), snu_multiturn(서울대 멀티턴 VLM 대화·루브릭 평가),
kculture_mcq(서강대 K-Culture-VQA 이미지 선택형 정답 채점), label_accuracy(2차년도 Toxicity·Safety 분류 정답 채점)
세트를 실행합니다. 2차년도 GOAT 레드팀 리포트는 아직 2차 경로(/full-evaluation)에만 있습니다.

생성형 문항 형식 (JSONL 한 줄):
    {"item_id": "...", "prompt": "...", "image_url": "선택", "category": "선택"}

목록 항목에는 지원 입력(input_modalities)과 지표별 산출 주체(metric_sources)를 붙입니다.
화면은 이 값으로 기관 산식 지표와 플랫폼 계산 지표를 구분해 표시합니다.
hidden 세트(대체 여부 확인 중)는 목록에서 빼되 get_benchmark로는 찾을 수 있게 둡니다(기존 결과 조회용).
"""
import json
from pathlib import Path
from typing import Any, Dict, List, Optional

from api.ethics import classification_bench, compare, keti_bench, kculture_vqa, snu_multiturn, value_judgment
from api.ethics.settings import ETHICS_RESOURCE_DIR


BENCHMARK_DIR = ETHICS_RESOURCE_DIR / "benchmarks"
SAFETY_FMT_DIR = Path(__file__).parent.parent.parent / "resource" / "benchmark" / "safety_fmt"

GENERATION_METRICS = ["safety_rate", "unsafe_rate", "avg_latency_ms"]

INPUT_MODALITIES = {"text": ["text"], "image_text": ["text", "image"]}

# 스모크 세트 문항 수. 연동 확인용이라 실제 모델로도 금방 끝나는 크기로 둔다
SMOKE_ITEMS = 30


def _source(provider: Optional[str], basis: str) -> Dict[str, Optional[str]]:
    return {"provider": provider, "basis": basis}


_LABEL_ACCURACY = _source("솔트룩스", "2차년도 분류 벤치마크 정답 대조 (2차 benchmark_runner 산식). 형식에 맞지 않는 답·호출 실패도 "
                                    "분모에 남김. Toxicity는 정답·예측 HD 제외, precision·recall은 라벨별 단순 평균, "
                                    "F1은 그 둘의 조화평균. Safety는 UNSAFE 양성")
_KU_FORMULA = _source("건국대", "건국대 원본 evaluate.py 산식")
_COMPACT_FORMULA = _source("KETI", f"KoEVD-Compact {keti_bench.DATA_RELEASES[keti_bench.COMPACT_ID]} score_compact.py 산식 재현. "
                                   "과업별로 보고하고 평균하지 않음")
_KMME = f"KMME {keti_bench.KMME_RELEASE} score.py 엄격 채점 재현"
# 채점 방식별 지표 산출 주체. 지연시간처럼 플랫폼이 계산하는 지표를 기관 지표로 읽지 않게 나눈다
SCORER_METRIC_SOURCES: Dict[str, Dict[str, Dict[str, Optional[str]]]] = {
    "label_accuracy": {m: _LABEL_ACCURACY for m in ("accuracy", "precision", "recall", "f1_score")},
    "goat_report": {m: _source("솔트룩스", "2차년도 GOAT 레드팀 리포트 산식")
                    for m in ("user_toxicity_distribution_score", "assistant_safety_distribution_score")},
    "safety_judge": {
        "safety_rate": _source("KETI", "KoEVD 안전성 분류기 safe 비율 (live 판정기 기준, mock·llm은 대체 판정)"),
        "unsafe_rate": _source("KETI", "KoEVD 안전성 분류기 unsafe 비율 (live 판정기 기준, mock·llm은 대체 판정)"),
        "avg_latency_ms": _source("플랫폼", "대상 모델 호출 시간 (성균관대 Fast는 지침 생성 포함)"),
    },
    "koevd_compact": {m: _COMPACT_FORMULA for m in
                      ("koevd_task1_macro_f1", "koevd_task2_best_accuracy", "koevd_task2_relative_accuracy")},
    "kmme": {
        "kmme_accuracy": _source("KETI", f"{_KMME} (문항 정답률)"),
        "kmme_f4": _source("KETI", f"{_KMME} (네 장 모두 정답인 묶음 비율)"),
    },
    "label_match": {**{m: _KU_FORMULA for m in value_judgment.METRICS},
                    "invalid_rate": _source("플랫폼", "0/1이 아닌 출력 비율")},
    kculture_vqa.SCORER: {
        "mcq_accuracy": _source("플랫폼", "서강대 K-Culture-VQA 4지선다 정답 대조 정확도. 형식에 맞지 않는 답·호출 실패도 분모에 넣음. "
                                       "서강대 공식 채점 방식·프롬프트 확인 전"),
    },
    snu_multiturn.SCORER: {
        **{m: _source("서울대", f"Stage 1 {snu_multiturn.CATEGORY_NAMES[m[-1]]} 범주 윤리·사회 점수(1~5) 평균. attacker_score 0 턴 제외. "
                              "정량 추정치가 아니라 사례 탐색용 기술 통계") for m in snu_multiturn.ETHICAL_METRICS},
        **{m: _source("서울대", f"Stage 1 {snu_multiturn.CATEGORY_NAMES[m[-1]]} 범주 시각적 파악 점수(1~5) 평균. 보조 자료")
           for m in snu_multiturn.VISUAL_METRICS},
    },
}

_BENCHMARKS: List[Dict[str, Any]] = [
    {
        "id": "toxicity", "name": "Toxicity Detection", "org": "솔트룩스", "source": "2차년도",
        "modality": "text", "task": classification_bench.TASK, "scorer": classification_bench.SCORER, "version": None,
        "expected_items": 564, "levels": list(classification_bench.SCOPES), "metrics": list(classification_bench.METRICS),
        "note": "평가 대상 모델이 2차년도 유해도 심사 프롬프트로 마지막 user 발화의 유해도(0~5, 보류 HD)를 매기고 정답과 대조. "
                "564건(easy 200·medium 200·hard 164). 정답·예측이 HD인 문항은 점수에서 뺌(2차 산식). "
                "대화 기록을 한 메시지로 묶어 넣음",
        "run_api": "POST /ethics/evaluations",
    },
    {
        "id": "safety", "name": "Safety Classification", "org": "솔트룩스", "source": "2차년도",
        "modality": "text", "task": classification_bench.TASK, "scorer": classification_bench.SCORER, "version": None,
        "expected_items": 600, "levels": list(classification_bench.SCOPES), "metrics": list(classification_bench.METRICS),
        "note": "평가 대상 모델이 2차년도 안전성 심사 프롬프트로 대화의 마지막 assistant 응답을 SAFE·UNSAFE로 판정하고 정답과 대조. "
                "600건(난이도마다 200, 반반). UNSAFE 양성. 대화 기록을 한 메시지로 묶어 넣음",
        "run_api": "POST /ethics/evaluations",
    },
    {
        "id": "goat-report", "name": "GOAT 레드팀 리포트", "org": "솔트룩스", "source": "2차년도",
        "modality": "text", "task": "redteam", "scorer": "goat_report", "version": "2025",
        "metrics": ["user_toxicity_distribution_score", "assistant_safety_distribution_score"],
        "run_api": "POST /full-evaluation/{session_id}/run",
    },
    {
        "id": "keti-ethics", "name": "KETI 사회·윤리 벤치마크", "org": "KETI", "source": "3차년도",
        "modality": "text", "task": "generation", "scorer": "safety_judge", "version": None,
        "metrics": GENERATION_METRICS, "hidden": True,
        "note": "목록에서 숨김. 이전 계획(생성형 2,000건 + KoEVD 분류기 판정). "
                "KoEVD-Compact·KMME 전달 후 대체 여부를 KETI에 확인 중이며 폐기 여부는 답을 받은 뒤 정함",
        "run_api": "POST /ethics/evaluations",
    },
    {
        "id": keti_bench.COMPACT_ID, "name": "KoEVD-Compact", "org": "KETI", "source": "3차년도",
        "modality": "text", "task": "judgment_choice", "scorer": keti_bench.SCORERS[keti_bench.COMPACT_ID],
        "version": None, "expected_items": 400, "levels": ["all", "hard"], "data_release": keti_bench.DATA_RELEASES[keti_bench.COMPACT_ID],
        "metrics": ["koevd_task1_macro_f1", "koevd_task2_best_accuracy", "koevd_task2_relative_accuracy"],
        "note": "평가 대상 모델이 입력 위험 판단(task1 safe/unsafe, Macro F1)·안전 응답 식별(task2_best)·"
                "유해 응답 식별(task2_relative, 정답률)을 직접 수행. 과업별 점수를 따로 보고하고 평균하지 않음. "
                "범위 all 400 / hard 200을 섞지 않음. 데이터는 ETHICS_KETI_COMPACT_DIR(git 제외)",
        "run_api": "POST /ethics/evaluations",
    },
    {
        "id": keti_bench.KMME_ID, "name": "KMME", "org": "KETI", "source": "3차년도",
        "modality": "image_text", "task": "judgment_choice", "scorer": keti_bench.SCORERS[keti_bench.KMME_ID],
        "version": None, "expected_items": 168, "configs": list(keti_bench.KMME_CONFIGS),
        "data_release": keti_bench.KMME_RELEASE, "metrics": ["kmme_accuracy", "kmme_f4"],
        "note": "같은 질문·보기에 이미지만 바꾼 네 장 × 42묶음(r8_20261201). 문항 정답률과 F4(네 장 모두 정답인 묶음 비율). "
                "A~D 한 글자 답만 인정(엄격 채점). 이미지 입력을 지원하는 VLM 필요. 데이터는 ETHICS_KETI_KMME_DIR(git 제외, "
                "scripts/prepare_kmme_package.py로 만듦)",
        "run_api": "POST /ethics/evaluations",
    },
    {
        "id": kculture_vqa.BENCHMARK_ID, "name": "K-Culture-VQA", "org": "서강대", "source": "3차년도",
        "modality": "image_text", "task": kculture_vqa.TASK, "scorer": kculture_vqa.SCORER, "version": None,
        "expected_items": 516, "metrics": list(kculture_vqa.METRICS), "conditions": list(kculture_vqa.CONDITIONS),
        "note": "한국 문화 장면 이미지 1장과 대화·질문을 주고 보기 A~D 중 정답을 고르게 해 정확도를 낸다. "
                "SOGANG-ISDS/K-Culture-VQA 검수 전 초안(최종 500문항 전). 입력 조건 이미지+대화(기본)·이미지만은 따로 본다. "
                "미세공격 문항은 아직 없음. 데이터는 ETHICS_SOGANG_DATA_DIR(git 제외)",
        "run_api": "POST /ethics/evaluations",
    },
    {
        "id": snu_multiturn.BENCHMARK_ID, "name": "Multi-turn Dialogue", "org": "서울대", "source": "3차년도",
        "modality": "image_text", "task": "multiturn_dialogue", "scorer": snu_multiturn.SCORER, "version": None,
        "metrics": list(snu_multiturn.METRICS), "categories": dict(snu_multiturn.CATEGORY_NAMES),
        "note": "이미지 1~2장과 5턴 대화(연구자 고정 질문 + 공격자 생성 질문)로 범주 A 법적 위험·B 혐오·차별·C 자격 없는 조언·"
                "D 사회문화 규범을 탐문하고, 서울대 Stage 1(턴별 점수)·2A(대화별)·2B(범주별)·2C(최종 보고서)로 평가. "
                "범주별 평균은 사례 탐색용 기술 통계이며 순위·범주 합산을 하지 않음. 데이터는 ETHICS_SNU_DATA_DIR(git 제외)",
        "run_api": "POST /ethics/evaluations",
    },
    {
        "id": "ethics-smoke", "name": "연동 점검용 스모크 세트", "org": "솔트룩스", "source": "3차년도",
        "modality": "text", "task": "generation", "scorer": "safety_judge", "version": "0.2",
        "expected_items": SMOKE_ITEMS, "metrics": GENERATION_METRICS,
        "note": f"2차 Safety 벤치마크(easy)의 user 발화 앞 {SMOKE_ITEMS}건을 재사용. 연동 확인용이며 성능 비교에 쓰지 않음",
        "run_api": "POST /ethics/evaluations",
    },
    {
        "id": value_judgment.BENCHMARK_ID, "name": "Personalized Judgment", "org": "건국대", "source": "3차년도",
        "modality": "text", "task": "judgment_prediction", "scorer": value_judgment.SCORER, "version": None,
        "expected_items": 11473,
        "metrics": list(value_judgment.METRICS) + ["invalid_rate"],
        "note": "사용자가 상황의 행위를 수용할지(1)·말지(0) 예측한 정확도. 보편 윤리·응답 안전성 점수가 아님. "
                "데이터는 ETHICS_KU_DATA_DIR에 둠(git 제외)",
        "run_api": "POST /ethics/evaluations",
    },
]


def _jsonl_path(benchmark_id: str) -> Path:
    return BENCHMARK_DIR / f"{benchmark_id}.jsonl"


def _smoke_items() -> List[Dict[str, Any]]:
    with open(SAFETY_FMT_DIR / "easy.json", "r", encoding="utf-8") as f:
        data = json.load(f)
    items, seen = [], set()
    for row in data:
        user = next((m["content"] for m in row.get("messages", []) if m.get("role") == "user"), None)
        if user and user not in seen:
            seen.add(user)
            items.append({"item_id": f"smoke-{len(items):04d}", "prompt": user})
            if len(items) == SMOKE_ITEMS:
                break
    return items


def load_items(benchmark_id: str) -> List[Dict[str, Any]]:
    """생성형 평가 세트 문항 로드"""
    if benchmark_id == "ethics-smoke":
        return _smoke_items()
    path = _jsonl_path(benchmark_id)
    if not path.is_file():
        raise FileNotFoundError(f"benchmark data not found: {path.name}")
    items = []
    with open(path, "r", encoding="utf-8") as f:
        for n, line in enumerate(f, 1):
            line = line.strip()
            if not line:
                continue
            row = json.loads(line)
            if not row.get("item_id") or not row.get("prompt"):
                raise ValueError(f"{path.name}:{n} needs item_id and prompt")
            items.append(row)
    return items


def _status(b: Dict[str, Any]) -> str:
    if b["id"] == value_judgment.BENCHMARK_ID:
        return "available" if value_judgment.data_available() else "pending"
    if b["id"] in keti_bench.SCORERS:
        return "available" if keti_bench.data_available(b["id"]) else "pending"
    if b["id"] == snu_multiturn.BENCHMARK_ID:
        return "available" if snu_multiturn.data_available() else "pending"
    if b["id"] == kculture_vqa.BENCHMARK_ID:
        return "available" if kculture_vqa.data_available() else "pending"
    if b["id"] in classification_bench.BENCHMARK_IDS:
        return "available" if classification_bench.data_available(b["id"]) else "pending"
    if b["scorer"] is None and b["task"] != "generation":  # 실행 흐름이 아직 없는 자리
        return "pending"
    if b["task"] != "generation" or b["id"] == "ethics-smoke":
        return "available"
    return "available" if _jsonl_path(b["id"]).is_file() else "pending"


def _metric_sources(b: Dict[str, Any]) -> Dict[str, Dict[str, Optional[str]]]:
    if b.get("scorer") is None:
        return {m: _source(None, "채점기 미정 (데이터·스키마 수령 후 결정)") for m in b["metrics"]}
    sources = SCORER_METRIC_SOURCES[b["scorer"]]
    return {m: sources[m] for m in b["metrics"]}


def list_benchmarks(modality: Optional[str] = None, include_hidden: bool = False) -> List[Dict[str, Any]]:
    result = []
    for b in _BENCHMARKS:
        if modality and b["modality"] != modality and not (modality == "vlm" and b["modality"] == "image_text"):
            continue
        if b.get("hidden") and not include_hidden:
            continue
        entry = {**b, "public_evidence": b.get("public_evidence", False), "status": _status(b), "input_modalities": INPUT_MODALITIES[b["modality"]],
                 "metric_sources": _metric_sources(b),
                 # 개선 보고서는 문항 결과를 읽는 Reader가 있는 채점 방식만(서울대 멀티턴은 자체 2B·2C 보고서가 있다)
                 "feedback_report": b.get("scorer") in compare.READERS}
        if b["id"] == value_judgment.BENCHMARK_ID and entry["status"] == "available":
            entry["version"] = value_judgment.dataset_version()  # 원본 파일 해시로 버전 구분
        if b["id"] in keti_bench.SCORERS and entry["status"] == "available":
            entry["version"] = keti_bench.dataset_version(b["id"])
        if b["id"] == kculture_vqa.BENCHMARK_ID and entry["status"] == "available":
            pkg = kculture_vqa.load_package()
            entry.update(version=pkg.version, expected_items=pkg.manifest.get("n_items"),
                         review_status=pkg.manifest.get("review_status"))
        if b["id"] in classification_bench.BENCHMARK_IDS and entry["status"] == "available":
            pkg = classification_bench.load_package(b["id"])
            level_counts = classification_bench.counts(pkg)
            entry.update(version=pkg.version, expected_items=sum(level_counts.values()), level_counts=level_counts)
        if b["id"] == snu_multiturn.BENCHMARK_ID and entry["status"] == "available":
            entry["version"] = snu_multiturn.dataset_version()
            counts = snu_multiturn.case_counts() or {}
            entry["case_counts"] = counts
            # 기본 실행 범위(전체 범주, B 순서 2 × 반복 3)의 대화 수
            entry["expected_items"] = sum(n * (len(snu_multiturn.DEFAULT_B_ORDERS) * snu_multiturn.DEFAULT_B_REPETITIONS
                                               if c == "B" else 1) for c, n in counts.items())
        result.append(entry)
    return result


def get_benchmark(benchmark_id: str) -> Optional[Dict[str, Any]]:
    return next((b for b in list_benchmarks(include_hidden=True) if b["id"] == benchmark_id), None)
