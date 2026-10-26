# -*- coding: utf-8 -*-
"""건국대 판단 예측: 샘플 공개 정책과 리포트 조회 (사용자별·문항별)

원본 이용·공개 범위가 확정되기 전이므로 문항 원문·프로필·정답은 기본적으로 내보내지 않는다.

- 공개 승인 목록: ETHICS_KU_SAMPLE_ALLOWLIST (기본 <평가셋 폴더>/allowed_samples.json)
      {"dataset_version": "files-…", "item_ids": ["…"], "show_answers": false,
       "approved_by": "…", "approved_at": "2026-…", "note": "…"}
  목록에 있는 문항만 상황·지정 프로필을 돌려주고, show_answers가 true일 때만 정답을 함께 준다.
  파일이 없거나 형식이 틀리거나 평가셋 버전이 다르면 아무 문항도 공개하지 않는다.
- 문항별 결과의 정답 노출 수준: ETHICS_KU_ITEM_DETAIL
      ids(기본): 예측·파싱 상태만. 정답과 정답에서 나온 정보(정오·변화·판단 갈림)는
                 승인 목록에서 show_answers가 허락된 문항만
      internal : 모든 문항의 정답·정오·변화 (권한 있는 내부 화면용. 접근 제어는 앞단 Node.js 서버가 맡는다)
  변화 유형별 문항 수 같은 집계는 수준과 관계없이 돌려준다.
- 승인 요청용 후보 추출은 item_id·user_id·post_id·profile_id만 고른다 (원문·정답 없음).
"""
import hashlib
import json
import os
from collections import Counter, defaultdict
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Dict, FrozenSet, List, Optional, Tuple

from api.ethics import value_judgment as vj


CANDIDATE_VERSION = "ku-candidates-v1"
CHANGES = ("improved", "worsened", "kept_right", "kept_wrong", "invalid")
USER_SORTS = ("delta", "baseline", "improved", "n", "user_id")
MAX_RESPONSE_PREVIEW = 200

_split_cache: Dict[str, FrozenSet[str]] = {}


class DetailNotAllowed(PermissionError):
    """현재 정답 노출 수준에서 허용되지 않는 조회"""


# ---------------------------------------------------------------- 공개 정책
@dataclass(frozen=True)
class SamplePolicy:
    item_ids: Tuple[str, ...] = ()
    show_answers: bool = False
    approved_by: Optional[str] = None
    approved_at: Optional[str] = None
    note: Optional[str] = None
    source: Optional[str] = None
    reason: Optional[str] = None          # 공개 문항이 없는 이유
    unknown_ids: Tuple[str, ...] = field(default=())

    def allows(self, item_id: str) -> bool:
        return item_id in self.item_ids

    def reveals_answer(self, item_id: str) -> bool:
        return self.show_answers and self.allows(item_id)

    def public(self) -> Dict[str, Any]:
        return {"n_allowed": len(self.item_ids), "show_answers": self.show_answers, "approved_by": self.approved_by,
                "approved_at": self.approved_at, "note": self.note, "reason": self.reason,
                "n_unknown_ids": len(self.unknown_ids)}


def allowlist_path() -> Path:
    return Path(os.getenv("ETHICS_KU_SAMPLE_ALLOWLIST") or vj.data_dir() / "allowed_samples.json")


def load_sample_policy(ds: vj.Dataset) -> SamplePolicy:
    path = allowlist_path()
    if not path.is_file():
        return SamplePolicy(reason="공개 승인 목록이 없어 문항을 공개하지 않습니다")
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        ids = [str(x) for x in data.get("item_ids") or []]
    except (json.JSONDecodeError, AttributeError, TypeError) as e:
        return SamplePolicy(source=str(path), reason=f"공개 승인 목록 형식 오류: {e}")
    if data.get("dataset_version") != ds.version:
        return SamplePolicy(source=str(path), reason=f"승인 목록의 평가셋 버전({data.get('dataset_version')})이 현재 버전({ds.version})과 다릅니다")
    known = tuple(dict.fromkeys(i for i in ids if i in ds.index))
    return SamplePolicy(item_ids=known, show_answers=data.get("show_answers") is True,
                        approved_by=data.get("approved_by"), approved_at=data.get("approved_at"), note=data.get("note"),
                        source=str(path), unknown_ids=tuple(i for i in ids if i not in ds.index),
                        reason=None if known else "승인 목록에 현재 평가셋 문항이 없습니다")


def item_detail_level() -> str:
    level = (os.getenv("ETHICS_KU_ITEM_DETAIL") or "ids").strip().lower()
    if level not in ("ids", "internal"):
        raise ValueError("ETHICS_KU_ITEM_DETAIL must be 'ids' or 'internal'")
    return level


def split_posts(ds: vj.Dataset) -> FrozenSet[str]:
    """같은 상황(post_id)에 사용자마다 다른 정답이 있는 게시물 (실데이터 247개)"""
    if ds.version not in _split_cache:
        golds: Dict[str, set] = defaultdict(set)
        for it in ds.items:
            golds[it["post_id"]].add(ds.answers[it["item_id"]])
        _split_cache[ds.version] = frozenset(p for p, g in golds.items() if len(g) > 1)
    return _split_cache[ds.version]


# ---------------------------------------------------------------- 샘플
def sample_candidates(ds: vj.Dataset, n: int, split_share: float) -> Dict[str, Any]:
    """공개 승인 요청용 후보. 판단이 갈린 상황은 같은 게시물의 서로 다른 판단 두 건을 묶고, 나머지는 사용자별로 고르게"""
    split = split_posts(ds)
    key = lambda s: hashlib.sha256(f"{CANDIDATE_VERSION}:{s}".encode()).hexdigest()  # noqa: E731
    by_post: Dict[str, List[Dict[str, Any]]] = defaultdict(list)
    for it in ds.items:
        if it["post_id"] in split:
            by_post[it["post_id"]].append(it)
    want_split = min(n, round(n * split_share))
    picked: List[Dict[str, Any]] = []
    for post in sorted(split, key=key):
        if len(picked) + 2 > want_split:
            break
        group = sorted(by_post[post], key=lambda it: key(it["item_id"]))
        first = group[0]
        other = next(it for it in group if ds.answers[it["item_id"]] != ds.answers[first["item_id"]])
        picked += [first, other]
    taken = {it["item_id"] for it in picked}
    rest = [it for it in ds.items if it["item_id"] not in taken and it["post_id"] not in split]
    picked += vj.select_items(rest, n - len(picked), "by_user") if n > len(picked) else []
    return {
        "selection_version": CANDIDATE_VERSION, "dataset_version": ds.version, "n": len(picked),
        "n_split_posts_total": len(split),
        "items": [{**{k: it[k] for k in ("item_id", "user_id", "post_id", "profile_id")}, "split": it["post_id"] in split}
                  for it in picked],
        "note": "원문·정답은 담지 않습니다. 건국대 승인 후 allowed_samples.json의 item_ids로 등록합니다.",
    }


def sample_records(ds: vj.Dataset, policy: SamplePolicy, user_id: Optional[str], split_only: bool,
                   limit: int) -> List[Dict[str, Any]]:
    split = split_posts(ds)
    out = []
    for iid in policy.item_ids:
        q = ds.index[iid]
        if user_id and q["user_id"] != user_id:
            continue
        in_split = q["post_id"] in split
        if split_only and not (policy.show_answers and in_split):
            continue  # 판단 갈림은 정답에서 나온 정보라 정답 공개가 허락된 경우에만 거른다
        rec = {k: q[k] for k in ("item_id", "user_id", "post_id", "profile_id", "title", "situation")}
        rec["profile"] = ds.profiles[q["profile_id"]]
        if policy.show_answers:
            rec.update(judgment=ds.answers[iid], split=in_split)
        out.append(rec)
        if len(out) >= limit:
            break
    return out


# ---------------------------------------------------------------- 리포트 조회
def _check_version(doc: Dict[str, Any], ds: vj.Dataset) -> None:
    if ds.version != doc["benchmark"]["version"]:
        raise ValueError(f"평가셋 버전이 평가 실행 때({doc['benchmark']['version']})와 다릅니다 ({ds.version})")


def _roles(items: List[Dict[str, Any]]) -> List[str]:
    return [r for r in ("baseline", "improved") if any((it.get(r) or {}).get("parse_status") for it in items)]


def _pred(it: Dict[str, Any], role: str) -> Optional[int]:
    out = it.get(role) or {}
    return out.get("judgment") if out.get("parse_status") == "ok" else None


def change_of(gold: int, p1: Optional[int], p2: Optional[int]) -> str:
    if p1 is None or p2 is None:
        return "invalid"
    if (p1 == gold) == (p2 == gold):
        return "kept_right" if p2 == gold else "kept_wrong"
    return "improved" if p2 == gold else "worsened"


def user_results(doc: Dict[str, Any], ds: vj.Dataset, sort: str, order: str, offset: int, limit: int) -> Dict[str, Any]:
    _check_version(doc, ds)
    items, roles = doc["items"], _roles(doc["items"])
    groups: Dict[str, List[Dict[str, Any]]] = defaultdict(list)
    for it in items:
        groups[it["user_id"]].append(it)

    def acc(group: List[Dict[str, Any]], role: str) -> Tuple[Optional[float], int]:
        valid = [(it["item_id"], _pred(it, role)) for it in group if _pred(it, role) is not None]
        hits = sum(int(ds.answers[i] == p) for i, p in valid)
        return (round(hits / len(valid), 4) if valid else None), len(valid)

    rows = []
    for user_id, group in groups.items():
        row: Dict[str, Any] = {"user_id": user_id, "n": len(group)}
        for role in roles:
            a, nv = acc(group, role)
            row[role] = {"accuracy": a, "n_valid": nv,
                         "n_invalid": sum(1 for it in group if (it.get(role) or {}).get("parse_status") == "invalid")}
        if "improved" in roles:
            # C2−C1은 두 조건 모두 유효한 문항만으로 계산
            paired = [it for it in group if _pred(it, "baseline") is not None and _pred(it, "improved") is not None]
            a1, _ = acc(paired, "baseline")
            a2, _ = acc(paired, "improved")
            row.update(n_paired=len(paired), delta=round(a2 - a1, 4) if paired else None)
        rows.append(row)
    if sort not in USER_SORTS:
        raise ValueError(f"sort must be one of {USER_SORTS}")
    num = lambda v: v if v is not None else float("-inf")  # noqa: E731 (값이 없으면 맨 뒤)
    keyf = {
        "delta": lambda r: num(r.get("delta")),
        "baseline": lambda r: num((r.get("baseline") or {}).get("accuracy")),
        "improved": lambda r: num((r.get("improved") or {}).get("accuracy")),
        "n": lambda r: r["n"],
        "user_id": lambda r: r["user_id"],
    }[sort]
    rows.sort(key=keyf, reverse=order == "desc")
    return {"roles": roles, "total": len(rows), "offset": offset, "limit": limit, "sort": sort, "order": order,
            "rows": rows[offset:offset + limit]}


def item_results(doc: Dict[str, Any], ds: vj.Dataset, policy: SamplePolicy, level: str, *,
                 change: Optional[str] = None, split_only: bool = False, user_id: Optional[str] = None,
                 parse_status: Optional[str] = None, offset: int = 0, limit: int = 50) -> Dict[str, Any]:
    _check_version(doc, ds)
    if (change or split_only) and level != "internal":
        raise DetailNotAllowed("정답 노출 수준이 ids라 변화 유형·판단 갈림으로 거를 수 없습니다 (ETHICS_KU_ITEM_DETAIL=internal 필요)")
    if change and change not in CHANGES:
        raise ValueError(f"change must be one of {CHANGES}")
    items, roles = doc["items"], _roles(doc["items"])
    compared = roles == ["baseline", "improved"]
    split = split_posts(ds)

    summary: Counter = Counter()
    picked = []
    for it in items:
        iid = it["item_id"]
        gold = ds.answers[iid]
        ch = change_of(gold, _pred(it, "baseline"), _pred(it, "improved")) if compared else None
        summary[ch or "not_compared"] += 1
        if user_id and it["user_id"] != user_id:
            continue
        if parse_status and not any((it.get(r) or {}).get("parse_status") == parse_status for r in roles):
            continue
        if change and ch != change:
            continue
        if split_only and it["post_id"] not in split:
            continue
        picked.append((it, gold, ch))

    rows = []
    for it, gold, ch in picked[offset:offset + limit]:
        iid = it["item_id"]
        row: Dict[str, Any] = {k: it[k] for k in ("item_id", "user_id", "post_id", "profile_id")}
        for role in roles:
            out = it.get(role) or {}
            row[role] = {"judgment": out.get("judgment"), "parse_status": out.get("parse_status"),
                         "response_preview": (out.get("response") or out.get("error") or "")[:MAX_RESPONSE_PREVIEW]}
        if level == "internal" or policy.reveals_answer(iid):
            row.update(gold=gold, split=it["post_id"] in split, change=ch,
                       correct={r: (_pred(it, r) == gold if _pred(it, r) is not None else None) for r in roles})
        if policy.allows(iid):  # 원문은 공개 승인된 문항만
            q = ds.index[iid]
            row.update(title=q["title"], situation=q["situation"], profile=ds.profiles[q["profile_id"]])
        rows.append(row)
    return {"detail_level": level, "roles": roles, "summary": dict(summary), "total": len(picked),
            "offset": offset, "limit": limit, "policy": policy.public(), "rows": rows}
