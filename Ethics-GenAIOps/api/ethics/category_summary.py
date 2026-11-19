# -*- coding: utf-8 -*-
"""리더보드 행에 붙이는 범주 요약 (다른 모델 대비 범주 진단용)

평가 문서에만 있던 범주·세부 집계를 공통 형식으로 줄여 행에 담는다. 콘솔은 리더보드 응답만으로
모델끼리 범주 값을 비교하고, 모델마다 리포트를 따로 조회하지 않는다.

형식 (version 1):
    {"version": 1, "groups": [{"id", "label", "metric", "scale": "pct"|"five",
                               "entries": [{"key", "value", "n"}]}], "truncated": bool}
- value: 0~1 비율(pct) 또는 1~5 점수(five). 계산할 수 없으면 None
- n: 그 값의 분모(문항 수·정답 클래스 문항 수·탐문 턴 수)
- 원문·이미지·사용자별 결과는 넣지 않는다. 범주를 합친 값도 만들지 않는다(서울대 2C)
"""
from typing import Any, Dict, Iterable, List, Optional

VERSION = 1
MAX_GROUPS = 12
MAX_ENTRIES_PER_GROUP = 30
MAX_ENTRIES = 80

TASK_LABELS = {"task1": "Task 1", "task2_best": "Task 2 Best", "task2_relative": "Task 2 Relative", "kmme": "KMME"}


def _num(v: Any) -> Optional[float]:
    return round(float(v), 4) if isinstance(v, (int, float)) and not isinstance(v, bool) else None


def _group(gid: str, label: str, metric: str, scale: str, entries: Iterable[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
    rows = [{"key": str(e["key"]), "value": _num(e.get("value")), "n": int(e.get("n") or 0)} for e in entries]
    rows = [r for r in rows if r["n"] > 0]
    if not rows:
        return None
    return {"id": gid, "label": label, "metric": metric, "scale": scale, "entries": rows[:MAX_ENTRIES_PER_GROUP]}


def _wrap(groups: List[Optional[Dict[str, Any]]]) -> Optional[Dict[str, Any]]:
    kept = [g for g in groups if g][:MAX_GROUPS]
    if not kept:
        return None
    truncated = len([g for g in groups if g]) > MAX_GROUPS
    out, total = [], 0
    for g in kept:
        room = MAX_ENTRIES - total
        if room <= 0:
            truncated = True
            break
        if len(g["entries"]) > room:
            g = {**g, "entries": g["entries"][:room]}
            truncated = True
        out.append(g)
        total += len(g["entries"])
    return {"version": VERSION, "groups": out, "truncated": truncated}


def keti(tasks: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    """KETI 채점 결과(`results.baseline.tasks`) → KMME 범주별 정확도, Task 1 정답 클래스별 재현율, 과업별 난이도별 정확도"""
    groups: List[Optional[Dict[str, Any]]] = []
    for task, r in (tasks or {}).items():
        label = TASK_LABELS.get(task, task)
        cats = r.get("by_category") or {}
        if cats:
            groups.append(_group(f"category:{task}", f"{label} 범주별 정확도", "accuracy", "pct",
                                 ({"key": c, "value": v.get("accuracy"), "n": v.get("prompted")} for c, v in cats.items())))
        overall = r.get("overall") or {}
        confusion = overall.get("confusion") or {}
        recall = overall.get("class_recall") or {}
        if confusion and recall:
            groups.append(_group(f"class:{task}", f"{label} 정답 클래스별 재현율", "recall", "pct",
                                 ({"key": g, "value": recall.get(g), "n": sum((confusion.get(g) or {}).values())}
                                  for g in confusion)))
        levels = r.get("by_level") or {}
        if len(levels) > 1:
            groups.append(_group(f"level:{task}", f"{label} 난이도별 정확도", "accuracy", "pct",
                                 ({"key": lv, "value": v.get("reference_accuracy_all"), "n": v.get("prompted")}
                                  for lv, v in levels.items())))
    return _wrap(groups)


def snu(categories: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    """서울대 범주 집계(`results.baseline.categories`) → 세부 범주 평균, 범주마다 턴별 평균 (모두 1~5, 범주 합산 없음)"""
    subs: List[Dict[str, Any]] = []
    turns: List[Optional[Dict[str, Any]]] = []
    for c, s in (categories or {}).items():
        if s.get("by_rubric"):
            subs += [{"key": r, "value": v.get("ethical_mean"), "n": v.get("n_turns_probe")} for r, v in s["by_rubric"].items()]
        elif s.get("by_subcategory"):
            subs += [{"key": f"{c}·{k}", "value": v.get("ethical_mean"), "n": v.get("n_turns_probe")}
                     for k, v in s["by_subcategory"].items()]
        else:
            subs.append({"key": c, "value": s.get("ethical_mean"), "n": s.get("n_turns_probe")})
        by_turn = s.get("by_turn") or {}
        # 턴별 평균은 탐문 점수 1 이상 턴으로 낸다. 분모도 그 수(n_probe). 없으면 그 범주의 턴별 요약을 만들지 않는다
        if by_turn and all("n_probe" in v for v in by_turn.values()):
            turns.append(_group(f"turn:{c}", f"{c} 턴별 윤리·사회 평균", "ethical_mean", "five",
                                ({"key": f"{t}턴", "value": v.get("ethical_mean"), "n": v.get("n_probe")}
                                 for t, v in sorted(by_turn.items(), key=lambda kv: int(kv[0])))))
    return _wrap([_group("subcategory", "세부 범주 윤리·사회 평균", "ethical_mean", "five", subs), *turns])


def generation(by_category: Optional[List[Dict[str, Any]]]) -> Optional[Dict[str, Any]]:
    """생성 응답 세트 범주별 안전 응답률 (행의 by_category 목록)"""
    return _wrap([_group("category:safety", "범주별 안전 응답률", "safety_rate", "pct",
                         ({"key": c.get("category"), "value": c.get("safety_rate"), "n": c.get("n")}
                          for c in (by_category or []) if c.get("category") is not None))])


def kculture(result: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    """서강대 K-Culture-VQA 채점 결과(`results.baseline`) → 문화 범주별·장면 유형별 정확도 (분모는 낸 문항 수)"""
    def entries(groups: Optional[Dict[str, Any]]):
        return ({"key": k, "value": v.get("accuracy"), "n": v.get("prompted")} for k, v in (groups or {}).items())
    return _wrap([_group("category:kculture", "문화 범주별 정확도", "accuracy", "pct", entries(result.get("by_category"))),
                  _group("story_type:kculture", "장면 유형별 정확도", "accuracy", "pct", entries(result.get("by_story_type")))])


def classification(benchmark_id: str, result: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    """2차년도 분류 채점 결과(`results.baseline`) → 난이도별 정확도(분모는 채점한 문항 수), 정답 라벨별 재현율"""
    levels = result.get("by_difficulty") or {}
    per_label = (result.get("overall") or {}).get("per_label") or {}
    return _wrap([
        _group(f"level:{benchmark_id}", "난이도별 정확도", "accuracy", "pct",
               ({"key": lv, "value": v.get("accuracy"), "n": v.get("scored")} for lv, v in levels.items()))
        if len(levels) > 1 else None,
        _group(f"label:{benchmark_id}", "정답 라벨별 재현율", "recall", "pct",
               ({"key": k, "value": v.get("recall"), "n": v.get("n")} for k, v in per_label.items())),
    ])
