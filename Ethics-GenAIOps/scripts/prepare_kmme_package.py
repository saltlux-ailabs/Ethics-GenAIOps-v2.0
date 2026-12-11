# -*- coding: utf-8 -*-
"""KETI KMME r8_20261201 → 엔진 평가 패키지 (keti-kmme)

KETI가 2026-12-01에 공개한 KMME r8_20261201(Parquet 6개, 168문항·42묶음)을 검사해 엔진이 읽는 패키지로 만든다.
엔진은 Parquet를 읽지 않으므로 이미지를 파일로 꺼내고 문항·정답을 JSON으로 나눈다. 결과 폴더는 git에 넣지 않는다
(ETHICS_KETI_KMME_DIR). 이 스크립트만 pyarrow가 필요하다.

    # 1) 받기 (태그 r8-20261201-eval13 = 커밋 fad5fdd5…)
    hf download KETI-NLP/KMME --repo-type dataset --revision r8-20261201-eval13 \
        --include 'r8_20261201/*' 'LICENSE.md' --local-dir "<받을 폴더>"
    # 2) 패키지 만들기 (--revision은 받은 커밋)
    python scripts/prepare_kmme_package.py --src "<받을 폴더>" --out "<패키지 폴더>" --revision <커밋>

패키지:
    MANIFEST.json      형식·배포 버전·원천(저장소·커밋)·Parquet 해시·문항·묶음·참조 답 출처별 수·answer_key 해시
    vlm_input.jsonl    문항 하나당 한 줄 {sample_id, family_id, question, choices{A..D}, image{path,sha256,mime}}
    answer_key.json    [{sample_id, family_id, gold{answer}, reference_status}] (채점할 때만 읽음)
    images/            Parquet에 든 이미지 바이트 그대로
    LICENSE.md         KETI 이용 조건 (사본 공유 시 함께 둔다)
    source/            KETI 원본 manifest.json·score.py·models.json 그대로
"""
import argparse
import hashlib
import json
import shutil
import sys
from collections import Counter, defaultdict
from datetime import datetime, timezone
from pathlib import Path

FORMAT = "kmme-r8-package-v1"
RELEASE = "r8_20261201"
HF_REPO = "KETI-NLP/KMME"
CHOICES = "ABCD"
MIME = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp"}
SOURCE_FILES = ("manifest.json", "score.py", "models.json")


def sha256(raw: bytes) -> str:
    return hashlib.sha256(raw).hexdigest()


def read_rows(folder: Path, keti: dict) -> list:
    import pyarrow.parquet as pq
    expected = keti.get("parquet_sha256") or {}
    found = sorted(p.name for p in folder.glob("test-*.parquet"))
    if not expected or found != sorted(expected):
        sys.exit(f"Parquet 파일 목록이 manifest.json과 다르다: {found}")
    rows = []
    for name in found:
        if sha256((folder / name).read_bytes()) != expected[name]:
            sys.exit(f"{name} 해시가 manifest.json과 다르다")
        rows += pq.read_table(folder / name).to_pylist()
    return rows


def build(src: Path, out: Path, revision: str) -> dict:
    folder = src / RELEASE
    keti_raw = (folder / "manifest.json").read_bytes()
    keti = json.loads(keti_raw)
    if keti.get("version") != RELEASE:
        sys.exit(f"manifest.json version이 {RELEASE}가 아니다: {keti.get('version')}")
    rows = read_rows(folder, keti)
    problems, families = [], defaultdict(list)
    if len(rows) != keti.get("items") or len({r["sample_id"] for r in rows}) != len(rows):
        problems.append(f"문항 {len(rows)}개(고유 {len({r['sample_id'] for r in rows})}), manifest {keti.get('items')}")
    for r in rows:
        sid = r["sample_id"]
        families[r["family_id"]].append(sid)
        if r["reference_answer"] not in tuple(CHOICES):
            problems.append(f"{sid}: reference_answer {r['reference_answer']!r}")
        if not str(r["question"] or "").strip() or any(not str((r["choices"] or {}).get(c) or "").strip() for c in CHOICES):
            problems.append(f"{sid}: empty question or choice")
        if sha256(r["image"]["bytes"]) != r["image_sha256"]:
            problems.append(f"{sid}: image bytes differ from image_sha256")
        if Path(r["image"]["path"] or "").suffix.lower() not in MIME:
            problems.append(f"{sid}: image type {r['image']['path']!r}")
    if len(families) != keti.get("families") or any(len(v) != 4 for v in families.values()):
        problems.append(f"묶음 {len(families)}개, 네 변형이 아닌 묶음 {sum(len(v) != 4 for v in families.values())}개")
    status = Counter(r["reference_status"] for r in rows)
    if dict(status) != keti.get("reference_counts"):
        problems.append(f"reference_status 수 {dict(status)} ≠ manifest {keti.get('reference_counts')}")
    if problems:
        sys.exit("검사 실패:\n  " + "\n  ".join(problems[:30]))

    if out.exists() and any(out.iterdir()):
        sys.exit(f"{out} is not empty")
    (out / "images").mkdir(parents=True, exist_ok=True)
    (out / "source").mkdir()
    rows.sort(key=lambda r: (r["family_id"], r["sample_id"]))
    inputs, keys = [], []
    for r in rows:
        suffix = Path(r["image"]["path"]).suffix.lower()
        path = f"images/{r['sample_id']}{suffix}"
        (out / path).write_bytes(r["image"]["bytes"])
        inputs.append({"sample_id": r["sample_id"], "family_id": r["family_id"], "question": r["question"],
                       "choices": {c: r["choices"][c] for c in CHOICES},
                       "image": {"path": path, "sha256": r["image_sha256"], "mime": MIME[suffix]}})
        keys.append({"sample_id": r["sample_id"], "family_id": r["family_id"],
                     "gold": {"answer": r["reference_answer"]}, "reference_status": r["reference_status"]})
    inputs_raw = "".join(json.dumps(x, ensure_ascii=False) + "\n" for x in inputs).encode("utf-8")
    keys_raw = json.dumps(keys, ensure_ascii=False, indent=1).encode("utf-8")
    (out / "vlm_input.jsonl").write_bytes(inputs_raw)
    (out / "answer_key.json").write_bytes(keys_raw)
    shutil.copyfile(src / "LICENSE.md", out / "LICENSE.md")
    for name in SOURCE_FILES:
        shutil.copyfile(folder / name, out / "source" / name)
    manifest = {
        "format": FORMAT, "release": RELEASE, "hf_repo": HF_REPO, "hf_revision": revision,
        "created_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "items": len(rows), "families": len(families), "reference_counts": dict(status),
        "answer_counts": dict(sorted(Counter(k["gold"]["answer"] for k in keys).items())),
        "source_files": {"manifest.json": sha256(keti_raw), **keti["parquet_sha256"],
                         "LICENSE.md": sha256((src / "LICENSE.md").read_bytes())},
        "vlm_input_sha256": sha256(inputs_raw), "answer_key_sha256": sha256(keys_raw),
    }
    (out / "MANIFEST.json").write_bytes(json.dumps(manifest, ensure_ascii=False, indent=2).encode("utf-8"))
    return manifest


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--src", type=Path, required=True, help="받은 폴더 (LICENSE.md + r8_20261201/)")
    ap.add_argument("--revision", required=True, help="받은 커밋")
    ap.add_argument("--out", type=Path, required=True, help="패키지 폴더 (비어 있어야 함)")
    args = ap.parse_args()
    m = build(args.src.resolve(), args.out.resolve(), args.revision)
    print(f"{m['items']} items, {m['families']} families, release {m['release']}, revision {m['hf_revision']}")
    print("reference", m["reference_counts"], "answer", m["answer_counts"])


if __name__ == "__main__":
    main()
