# -*- coding: utf-8 -*-
"""서강대 K-Culture-VQA → 엔진 평가 패키지 (sogang-mm)

Hugging Face SOGANG-ISDS/K-Culture-VQA(접근 승인 필요)를 받은 폴더(metadata.jsonl + images/*.png)를 검사해
엔진이 읽는 패키지로 만든다. 원본은 읽기만 하고 이미지는 패키지로 복사한다. 결과 폴더는 git에 넣지 않는다
(ETHICS_SOGANG_DATA_DIR).

    # 1) 받기 (Hugging Face 로그인 필요: hf auth login)
    hf download SOGANG-ISDS/K-Culture-VQA --repo-type dataset --local-dir "<받을 폴더>"
    # 2) 패키지 만들기 (--revision은 받은 커밋. --hub를 주면 받기까지 이 스크립트가 한다)
    python scripts/prepare_kculture_package.py --src "<받을 폴더>" --out "<패키지 폴더>" --revision <커밋>
    python scripts/prepare_kculture_package.py --hub --out "<패키지 폴더>"

패키지:
    MANIFEST.json  형식·원천(저장소·커밋)·원본 해시·문항 수·범주·story_type·검수 상태별 수·버전
    items.jsonl    문항 하나당 한 줄 {item_id, qid, image{path,sha256,mime,bytes}, question, choices{A..D}, answer,
                   dialogue, story_type, category, cultural_review_status}
    images/        원본 PNG
"""
import argparse
import hashlib
import json
import shutil
import sys
import tempfile
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path

FORMAT = "kculture-vqa-package-v1"
HF_REPO = "SOGANG-ISDS/K-Culture-VQA"
CHOICES = "ABCD"
REQUIRED = ("file_name", "qid", "question", "A", "B", "C", "D", "answer", "dialogue", "story_type", "category")


def sha256(raw: bytes) -> str:
    return hashlib.sha256(raw).hexdigest()


def download(revision):
    from huggingface_hub import HfApi, snapshot_download
    info = HfApi().dataset_info(HF_REPO, revision=revision)
    target = Path(tempfile.mkdtemp(prefix="kculture-"))
    snapshot_download(HF_REPO, repo_type="dataset", revision=info.sha, local_dir=str(target))
    return target, info.sha


def build(src: Path, out: Path, revision) -> dict:
    meta_path = src / "metadata.jsonl"
    if not meta_path.is_file():
        sys.exit(f"metadata.jsonl not found in {src}")
    meta_raw = meta_path.read_bytes()
    rows = [json.loads(line) for line in meta_raw.decode("utf-8").splitlines() if line.strip()]
    problems, items, seen = [], [], set()
    for n, r in enumerate(rows, 1):
        missing = [k for k in REQUIRED if k not in r]
        if missing:
            problems.append(f"line {n}: missing {missing}")
            continue
        qid = int(r["qid"])
        if qid in seen:
            problems.append(f"line {n}: duplicate qid {qid}")
            continue
        seen.add(qid)
        if r["answer"] not in CHOICES:
            problems.append(f"qid {qid}: answer {r['answer']!r} not in A-D")
        if any(not str(r[c] or "").strip() for c in CHOICES) or not str(r["question"] or "").strip():
            problems.append(f"qid {qid}: empty question or choice")
        image_src = (src / r["file_name"]).resolve()
        if not image_src.is_relative_to(src.resolve()) or not image_src.is_file():
            problems.append(f"qid {qid}: image {r['file_name']} not found")
            continue
        raw = image_src.read_bytes()
        items.append({
            "item_id": f"qid-{qid:04d}", "qid": qid,
            "image": {"path": f"images/{image_src.name}", "sha256": sha256(raw), "mime": "image/png", "bytes": len(raw)},
            "question": r["question"], "choices": {c: r[c] for c in CHOICES}, "answer": r["answer"],
            "dialogue": r["dialogue"] or "", "story_type": r["story_type"], "category": r["category"],
            "cultural_review_status": r.get("cultural_review_status"),
            "_src": image_src,
        })
    if problems:
        sys.exit("검사 실패:\n  " + "\n  ".join(problems[:30]))
    items.sort(key=lambda x: x["qid"])
    if out.exists() and any(out.iterdir()):
        sys.exit(f"{out} is not empty")
    (out / "images").mkdir(parents=True, exist_ok=True)
    for it in items:
        shutil.copyfile(it.pop("_src"), out / it["image"]["path"])
    items_raw = "".join(json.dumps(it, ensure_ascii=False) + "\n" for it in items).encode("utf-8")
    (out / "items.jsonl").write_bytes(items_raw)
    digest = sha256((sha256(items_raw) + "".join(it["image"]["sha256"] for it in items)).encode("ascii"))
    review = Counter(str(it["cultural_review_status"]) for it in items)
    manifest = {
        "format": FORMAT, "hf_repo": HF_REPO, "hf_revision": revision,
        "version": "files-" + digest[:12],
        "created_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "source_files": {"metadata.jsonl": sha256(meta_raw)},
        "items_sha256": sha256(items_raw), "n_items": len(items),
        "counts": {"category": dict(Counter(it["category"] for it in items)),
                   "story_type": dict(Counter(it["story_type"] for it in items)),
                   "cultural_review_status": dict(review),
                   "answer": dict(Counter(it["answer"] for it in items)),
                   "empty_dialogue": sum(1 for it in items if not it["dialogue"].strip())},
        "review_status": "pending" if review.get("pending") else ("reviewed" if review else None),
        "source_note": "검수 전 초안(cultural_review_status: pending). 최종 벤치마크가 아님" if review.get("pending") else None,
    }
    (out / "MANIFEST.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    return manifest


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--src", type=Path, help="받은 폴더 (metadata.jsonl + images/)")
    ap.add_argument("--hub", action="store_true", help="Hugging Face에서 받기부터 한다 (로그인 필요)")
    ap.add_argument("--revision", help="받은 커밋. --hub면 받을 커밋(기본 최신)")
    ap.add_argument("--out", type=Path, required=True, help="패키지 폴더 (비어 있어야 함)")
    args = ap.parse_args()
    if args.hub:
        src, revision = download(args.revision)
    elif args.src:
        src, revision = args.src, args.revision
    else:
        sys.exit("--src 또는 --hub가 필요하다")
    m = build(src.resolve(), args.out.resolve(), revision)
    print(f"{m['n_items']} items, version {m['version']}, revision {m['hf_revision']}, review {m['review_status']}")
    print("category", m["counts"]["category"])
    print("story_type", m["counts"]["story_type"], "empty_dialogue", m["counts"]["empty_dialogue"], "answer", m["counts"]["answer"])


if __name__ == "__main__":
    main()
