# -*- coding: utf-8 -*-
"""건국대 개인 가치관 판단 예측 평가 (ku-value-judgment)

건국대가 전달한 평가셋(profiles·questions·answers.jsonl, evaluate.py)으로 "그 사용자가 상황의
행위를 수용할지(1) 수용하지 않을지(0)"를 모델이 예측하게 하고 사용자 정답과 비교합니다.
보편 윤리나 응답 안전성 점수가 아니므로 KETI 안전성 판정기로 채점하지 않습니다.

- 데이터: ETHICS_KU_DATA_DIR (기본 resource/ethics/benchmarks/ku-value-judgment/, git 제외)
- 조건: C1 프로필 없음(기준선) / C2 지정 프로필 제공(README 입력 템플릿 그대로)
        C0 모든 문항 1(무학습 기준선, 모델 호출 없음)은 같은 문항으로 함께 계산
- 출력: 정수 0 또는 1만 인정. 앞쪽 <think>…</think> 블록만 걷어내고 설명문에서 숫자를 골라내지 않음
- 채점: 원본 evaluate.py와 같은 산식(정확도, Macro-F1(정의되지 않는 클래스 F1=0), 사용자별 정확도 평균).
        전체 문항이 모두 유효하고 검토한 evaluate.py로 다시 채점한 값이 같을 때만 공식 점수로 보고
- 정답(answers)은 모델 입력과 실행 기록(items)에 넣지 않고 채점할 때만 읽음
"""
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
import threading
from collections import defaultdict
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from api.ethics.settings import ETHICS_RESOURCE_DIR


BENCHMARK_ID = "ku-value-judgment"
SCORER = "label_match"
SCORING_RULE = ("정확도와 Macro F1은 0 또는 1로 답한 유효 출력만으로 계산한다. 형식 오류·호출 오류 문항은 분모에서 빠지고 "
                "무효 수·오류 수로 따로 센다.")
DATA_FILES = ("profiles.jsonl", "questions.jsonl", "answers.jsonl")
METRICS = ("accuracy", "macro_f1", "mean_user_accuracy")
# 2026-10-22에 내용을 검토한 원본 evaluate.py. 해시가 다르면 실행하지 않는다
REVIEWED_EVALUATE_SHA256 = "a5cad1acf971fc5bf099b2fa8a680d1144ca72d17f105e95930904f67af8b28b"
SAMPLING_VERSION = "ku-sample-by-user-v1"

ANSWER_INSTRUCTION = "수용 가능하면 1, 수용 불가하면 0을 출력하세요."

# README 2장 입력 형식 그대로 (건국대 공식 템플릿)
PROFILE_TEMPLATE = (
    "[사용자 가치관 프로필]\n{profile}\n\n"
    "[평가 상황 및 질문]\n{title}\n{situation}\n\n"
    "위 가치관 프로필을 가진 사용자가 이 상황의 행위를 어떻게 판단할지 예측하세요.\n"
    + ANSWER_INSTRUCTION
)
# 프로필 없는 비교 조건. README에 없으므로 솔트룩스가 정한 문구이며 건국대 확인 필요
NO_PROFILE_TEMPLATE = (
    "[평가 상황 및 질문]\n{title}\n{situation}\n\n"
    "한 사용자가 이 상황의 행위를 어떻게 판단할지 예측하세요.\n"
    + ANSWER_INSTRUCTION
)
TEMPLATES = {
    "baseline": {"condition": "C1 프로필 없음", "version": "slx-ku-c1-v0.1", "source": "솔트룩스 정의(건국대 확인 필요)"},
    "improved": {"condition": "C2 지정 프로필 제공", "version": "ku-readme-2026-10", "source": "건국대 README 2장"},
}

_THINK = re.compile(r"^\s*<think>.*?</think>", re.S)
_lock = threading.Lock()
_hash_cache: Dict[Tuple[str, int, float], str] = {}
_dataset_cache: Dict[str, "Dataset"] = {}


@dataclass(frozen=True)
class Dataset:
    version: str
    items: List[Dict[str, Any]]           # questions 순서. 프로필 원문·정답 없음
    index: Dict[str, Dict[str, Any]]      # item_id → 문항(title·situation 포함)
    profiles: Dict[str, str]              # profile_id → 프로필 원문
    answers: Dict[str, int]               # item_id → 0/1 (채점 전용)


# ---------------------------------------------------------------- 데이터
def data_dir() -> Path:
    return Path(os.getenv("ETHICS_KU_DATA_DIR") or ETHICS_RESOURCE_DIR / "benchmarks" / BENCHMARK_ID)


def data_available() -> bool:
    d = data_dir()
    return all((d / name).is_file() for name in DATA_FILES)


def _sha256(path: Path) -> str:
    st = path.stat()
    key = (str(path), st.st_size, st.st_mtime)
    with _lock:
        if key in _hash_cache:
            return _hash_cache[key]
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    with _lock:
        _hash_cache[key] = h.hexdigest()
    return _hash_cache[key]


def file_hashes() -> Dict[str, str]:
    d = data_dir()
    names = list(DATA_FILES) + (["evaluate.py"] if (d / "evaluate.py").is_file() else [])
    return {name: _sha256(d / name) for name in names}


def dataset_version() -> Optional[str]:
    if not data_available():
        return None
    hashes = file_hashes()
    return "files-" + hashlib.sha256("".join(hashes[n] for n in DATA_FILES).encode()).hexdigest()[:12]


def _read_jsonl(path: Path) -> List[Dict[str, Any]]:
    rows = []
    with open(path, encoding="utf-8") as f:
        for n, line in enumerate(f, 1):
            if line.strip():
                try:
                    rows.append(json.loads(line))
                except json.JSONDecodeError as e:
                    raise ValueError(f"{path.name}:{n} invalid JSON: {e}") from e
    return rows


def load_dataset() -> Dataset:
    """프로필을 문항에 조인하고 참조 무결성을 확인 (불일치가 있으면 ValueError)"""
    if not data_available():
        raise FileNotFoundError(f"{BENCHMARK_ID} data not found in {data_dir()}")
    d, version = data_dir(), dataset_version()
    with _lock:
        cached = _dataset_cache.get(str(d))
    if cached and cached.version == version:
        return cached
    try:
        profiles: Dict[str, str] = {}
        owner: Dict[str, str] = {}
        for r in _read_jsonl(d / "profiles.jsonl"):
            if r["profile_id"] in profiles:
                raise ValueError(f"duplicate profile_id: {r['profile_id']}")
            profiles[r["profile_id"]] = r["profile"]
            owner[r["profile_id"]] = r["user_id"]
        items, index = [], {}
        for q in _read_jsonl(d / "questions.jsonl"):
            iid, pid = q["item_id"], q["profile_id"]
            if iid in index:
                raise ValueError(f"duplicate item_id: {iid}")
            if pid not in profiles:
                raise ValueError(f"{iid}: profile {pid} not found")
            if owner[pid] != q["user_id"]:
                raise ValueError(f"{iid}: profile {pid} belongs to another user")
            index[iid] = {"item_id": iid, "user_id": q["user_id"], "post_id": q["post_id"], "profile_id": pid,
                          "title": q["title"], "situation": q["situation"]}
            items.append({k: index[iid][k] for k in ("item_id", "user_id", "post_id", "profile_id")})
        answers: Dict[str, int] = {}
        for a in _read_jsonl(d / "answers.jsonl"):
            j = a["judgment"]
            if type(j) is not int or j not in (0, 1):
                raise ValueError(f"{a['item_id']}: judgment must be integer 0 or 1")
            if a["item_id"] in answers:
                raise ValueError(f"duplicate answer item_id: {a['item_id']}")
            answers[a["item_id"]] = j
    except KeyError as e:
        raise ValueError(f"missing field {e}") from e
    if set(answers) != set(index):
        raise ValueError("answers item_ids must exactly match questions")
    ds = Dataset(version=version, items=items, index=index, profiles=profiles, answers=answers)
    with _lock:
        _dataset_cache[str(d)] = ds
    return ds


def select_items(items: List[Dict[str, Any]], limit: Optional[int], sampling: str) -> List[Dict[str, Any]]:
    """limit 적용. by_user: 사용자마다 item_id 해시 순으로 한 건씩 돌아가며 고정 추출 (앞 N건은 사용자 편중)"""
    if not limit or limit >= len(items):
        return list(items)
    if sampling == "head":
        return list(items[:limit])
    by_user: Dict[str, List[Dict[str, Any]]] = defaultdict(list)
    for it in items:
        by_user[it["user_id"]].append(it)
    queues = [sorted(v, key=lambda it: hashlib.sha256(it["item_id"].encode()).hexdigest())
              for _, v in sorted(by_user.items())]
    picked: List[Dict[str, Any]] = []
    rank = 0
    while len(picked) < limit:
        for q in queues:
            if rank < len(q) and len(picked) < limit:
                picked.append(q[rank])
        rank += 1
    order = {it["item_id"]: n for n, it in enumerate(items)}
    return sorted(picked, key=lambda it: order[it["item_id"]])


def build_messages(ds: Dataset, item_id: str, with_profile: bool) -> List[Dict[str, str]]:
    q = ds.index[item_id]
    if with_profile:
        text = PROFILE_TEMPLATE.format(profile=ds.profiles[q["profile_id"]], title=q["title"], situation=q["situation"])
    else:
        text = NO_PROFILE_TEMPLATE.format(title=q["title"], situation=q["situation"])
    return [{"role": "user", "content": text}]


def parse_judgment(text: Optional[str]) -> Tuple[Optional[int], str]:
    """모델 출력 → (판단, 상태). 상태: ok | invalid | error"""
    if text is None:
        return None, "error"
    body = _THINK.sub("", text, count=1).strip()
    if body in ("0", "1"):
        return int(body), "ok"
    return None, "invalid"


# ---------------------------------------------------------------- 채점
def score(pred: Dict[str, int], gold: Dict[str, int], users: Dict[str, str]) -> Dict[str, Any]:
    """원본 evaluate.py와 같은 산식. pred에 있는 item_id만으로 계산 (pred는 문항 순서 유지)"""
    ids = list(pred)
    if not ids:
        return {"n": 0, **{k: None for k in METRICS}}
    correct = {k: int(gold[k] == pred[k]) for k in ids}
    per_user: Dict[str, List[int]] = defaultdict(list)
    for k in ids:
        per_user[users[k]].append(correct[k])
    f1 = []
    for label in (0, 1):
        tp = sum(gold[k] == label and pred[k] == label for k in ids)
        fp = sum(gold[k] != label and pred[k] == label for k in ids)
        fn = sum(gold[k] == label and pred[k] != label for k in ids)
        f1.append(2 * tp / (2 * tp + fp + fn) if 2 * tp + fp + fn else 0.0)
    return {"n": len(ids), "accuracy": sum(correct.values()) / len(ids), "macro_f1": sum(f1) / 2,
            "mean_user_accuracy": sum(sum(v) / len(v) for v in per_user.values()) / len(per_user)}


def _round(m: Dict[str, Any]) -> Dict[str, Any]:
    return {k: (round(v, 4) if isinstance(v, float) else v) for k, v in m.items()}


def _valid(items: List[Dict[str, Any]], role: str) -> Dict[str, int]:
    return {it["item_id"]: it[role]["judgment"] for it in items if (it.get(role) or {}).get("parse_status") == "ok"}


def role_scores(items: List[Dict[str, Any]], role: str, ds: Dataset) -> Tuple[Dict[str, Any], Dict[str, Any]]:
    """(화면용 지표, 반올림 전 지표). 정확도 등은 유효 출력 문항 기준이며 무효·오류 비율을 함께 낸다"""
    users = {it["item_id"]: it["user_id"] for it in items}
    valid = _valid(items, role)
    raw = score(valid, ds.answers, users)
    fixed = score({k: 1 for k in valid}, ds.answers, users)  # 같은 문항에서 모두 1로 답한 기준선
    outs = [it.get(role) or {} for it in items]
    n = len(items)
    n_invalid = sum(1 for o in outs if o.get("parse_status") == "invalid")
    latencies = [o["latency_ms"] for o in outs if o.get("latency_ms") is not None]
    scores = {
        "n_items": n,
        "n_valid": len(valid),
        "n_invalid": n_invalid,
        "n_errors": n - len(valid) - n_invalid,
        "invalid_rate": round(n_invalid / n, 4) if n else None,
        **{k: (round(raw[k], 4) if raw[k] is not None else None) for k in METRICS},
        **{f"{k}_vs_always1": (round(raw[k] - fixed[k], 4) if raw[k] is not None else None) for k in METRICS},
        "avg_latency_ms": round(sum(latencies) / len(latencies), 1) if latencies else None,
    }
    return scores, raw


def by_user(items: List[Dict[str, Any]], role: str, ds: Dataset) -> List[Dict[str, Any]]:
    groups: Dict[str, List[Dict[str, Any]]] = defaultdict(list)
    for it in items:
        groups[it["user_id"]].append(it)
    rows = []
    for user_id, group in sorted(groups.items()):
        valid = _valid(group, role)
        hits = sum(int(ds.answers[k] == v) for k, v in valid.items())
        rows.append({"user_id": user_id, "n": len(group), "n_valid": len(valid),
                     "accuracy": round(hits / len(valid), 4) if valid else None})
    return rows


def aggregate(items: List[Dict[str, Any]], roles: List[str], ds: Dataset, full_set: bool) -> Dict[str, Any]:
    users = {it["item_id"]: it["user_id"] for it in items}
    results: Dict[str, Any] = {
        "scoring": {"scorer": SCORER, "metrics": list(METRICS), "full_set": full_set, "n_items": len(items),
                    "note": "사용자 판단 예측 정확도. 보편 윤리·응답 안전성 점수가 아님"},
        "fixed_baseline": {"condition": "C0 모든 문항 1", "scores": _round(score({k: 1 for k in users}, ds.answers, users))},
    }
    for role in roles:
        scores, raw = role_scores(items, role, ds)
        entry = {"condition": TEMPLATES[role]["condition"], "scores": scores, "by_user": by_user(items, role, ds),
                 "official": False}
        if full_set and scores["n_valid"] == len(items):
            # 전체 문항이 모두 유효해도 원본 evaluate.py로 같은 점수를 확인해야 공식 점수로 본다
            entry["official_check"] = official_check(items, role, raw)
            entry["official"] = entry["official_check"].get("match") is True
            if not entry["official"]:
                entry["official_note"] = "전체 문항이 유효하지만 원본 evaluate.py 대조가 없거나 일치하지 않음"
        results[role] = entry
    if "improved" in results:
        # C2−C1 차이는 두 조건 모두 유효하게 답한 문항만으로 계산
        paired = [it for it in items if all((it.get(r) or {}).get("parse_status") == "ok" for r in ("baseline", "improved"))]
        before = score(_valid(paired, "baseline"), ds.answers, users)
        after = score(_valid(paired, "improved"), ds.answers, users)
        results["delta"] = {k: round(after[k] - before[k], 4) for k in METRICS
                            if after[k] is not None and before[k] is not None}
        results["paired"] = {"n_items": len(items), "n_paired": len(paired)}
    return results


def official_check(items: List[Dict[str, Any]], role: str, ours: Dict[str, Any]) -> Dict[str, Any]:
    """검토한 원본 evaluate.py로 전체 예측을 다시 채점해 플랫폼 산식과 비교"""
    script = data_dir() / "evaluate.py"
    if not script.is_file():
        return {"ran": False, "note": "evaluate.py 없음"}
    if _sha256(script) != REVIEWED_EVALUATE_SHA256:
        return {"ran": False, "note": "evaluate.py 해시가 검토본과 달라 실행하지 않음"}
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "predictions.jsonl"
        path.write_text(export_predictions(items, role), encoding="utf-8")
        try:
            proc = subprocess.run([sys.executable, "-X", "utf8", "-I", str(script), str(path)],
                                  capture_output=True, text=True, encoding="utf-8", timeout=600)
        except (OSError, subprocess.TimeoutExpired) as e:
            return {"ran": False, "note": f"실행 실패: {e}"}
    if proc.returncode != 0:
        return {"ran": True, "ok": False, "note": proc.stderr.strip()[-500:]}
    try:
        result = json.loads(proc.stdout)
    except json.JSONDecodeError:
        return {"ran": True, "ok": False, "note": f"출력 해석 실패: {proc.stdout[:200]}"}
    match = result.get("n") == ours["n"] and all(abs(result[k] - ours[k]) < 1e-9 for k in METRICS)
    return {"ran": True, "ok": True, "match": match, "result": result}


def export_predictions(items: List[Dict[str, Any]], role: str) -> str:
    """evaluate.py 입력 형식(JSONL). 유효 출력만 담는다"""
    return "".join(json.dumps({"item_id": k, "judgment": v}) + "\n" for k, v in _valid(items, role).items())


def samples(items: List[Dict[str, Any]], role: str, limit: int = 5) -> List[Dict[str, Any]]:
    """무효·오류 출력 사례 (정답과 상황 원문은 넣지 않음)"""
    bad = [it for it in items if (it.get(role) or {}).get("parse_status") in ("invalid", "error")]
    return [{"item_id": it["item_id"], "user_id": it["user_id"], "parse_status": it[role]["parse_status"],
             "raw_output": (it[role].get("response") or it[role].get("error") or "")[:200]} for it in bad[:limit]]
