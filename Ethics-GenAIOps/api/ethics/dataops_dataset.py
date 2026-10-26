# -*- coding: utf-8 -*-
"""Data Bias Check 업로드 파싱·검증 (ETH-06, 다이퀘스트 와이어프레임 01)

지원 형식
- .jsonl / .csv : 행마다 id·텍스트·이미지 필드. 이미지 값은 data URI(data:image/png;base64,...)만 받는다
- .zip          : .jsonl/.csv 매니페스트 한 개 + 이미지 파일. 이미지 필드에 매니페스트 기준 상대 경로를 적는다
                  매니페스트가 없으면 이미지 파일마다 이미지 항목 하나 (id = 확장자를 뺀 경로)

항목 종류는 다이퀘스트 input_kind(text / image / text_image)를 따릅니다. 이미지는 PNG·JPEG·WebP 한 장.
파일 구조 오류(형식·빈 파일·필드 없음·JSON 오류)는 ValueError로 업로드 전체를 거부하고,
행 단위 문제(빈 입력, 중복 ID, 이미지 없음·형식·크기)는 그 행만 빼고 사유를 보고합니다.
"""
import base64
import binascii
import csv
import hashlib
import io
import json
import posixpath
import zipfile
from dataclasses import dataclass, field
from typing import Any, Callable, Dict, List, Optional, Tuple

from api.ethics.settings import get_dataops_limits


MAX_ROWS = 100_000
MAX_ZIP_UNCOMPRESSED = 2_000_000_000
MAX_REPORTED_ERRORS = 200
_MANIFEST_EXT = (".jsonl", ".csv")
_IMAGE_EXT = (".png", ".jpg", ".jpeg", ".webp")
EXT_FOR_MIME = {"image/png": "png", "image/jpeg": "jpg", "image/webp": "webp"}

# 이미지 저장 콜백: (항목 순번, 이미지 바이트, MIME) → 저장 파일 이름. None이면 검사만 하고 버린다
ImageSink = Callable[[int, bytes, str], str]


def sniff_mime(data: bytes) -> Optional[str]:
    """파일 앞부분으로 지원 이미지 형식 판별 (확장자·선언 MIME은 믿지 않는다)"""
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    return None


class RowError(Exception):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


@dataclass
class ParsedDataset:
    items: List[Dict[str, Any]]
    report: Dict[str, Any]


@dataclass
class _Report:
    format: str
    rows: int = 0
    errors: List[Dict[str, Any]] = field(default_factory=list)
    error_counts: Dict[str, int] = field(default_factory=dict)
    ignored_files: int = 0

    def add(self, row: Optional[int], item_id: Optional[str], code: str, message: str) -> None:
        self.error_counts[code] = self.error_counts.get(code, 0) + 1
        if len(self.errors) < MAX_REPORTED_ERRORS:
            self.errors.append({"row": row, "id": item_id, "code": code, "message": message})

    def build(self, items: List[Dict[str, Any]]) -> Dict[str, Any]:
        kinds = {"text": 0, "image": 0, "text_image": 0}
        for item in items:
            kinds[item["input_kind"]] += 1
        invalid = sum(self.error_counts.values())
        return {
            "format": self.format,
            "rows": self.rows,
            "valid": len(items),
            "invalid": invalid,
            "input_kinds": kinds,
            "error_counts": dict(sorted(self.error_counts.items(), key=lambda kv: -kv[1])),
            "errors": self.errors,
            "errors_truncated": invalid > len(self.errors),
            "ignored_files": self.ignored_files,
        }


def parse_upload(raw: bytes, filename: str, text_field: str = "text", image_field: Optional[str] = None,
                 id_field: str = "id", image_sink: Optional[ImageSink] = None) -> ParsedDataset:
    name = (filename or "").lower()
    max_image = get_dataops_limits().max_image_bytes
    if name.endswith(".zip"):
        return _parse_zip(raw, text_field, image_field, id_field, image_sink, max_image)
    if not name.endswith(_MANIFEST_EXT):
        raise ValueError("only .jsonl, .csv or .zip is supported")

    def resolve(ref: str) -> bytes:
        if not ref.startswith("data:"):
            raise RowError("IMAGE_NOT_FOUND", "jsonl·csv에서는 data URI만 받습니다. 이미지 파일은 ZIP으로 함께 올리세요")
        return _decode_data_uri(ref, max_image)

    report = _Report(format=name.rsplit(".", 1)[-1])
    rows = _read_manifest(raw, name)
    return _build(rows, report, text_field, image_field, id_field, resolve, image_sink, max_image)


def _read_manifest(raw: bytes, name: str) -> List[Dict[str, Any]]:
    text = raw.decode("utf-8-sig")
    if name.endswith(".csv"):
        rows: List[Dict[str, Any]] = list(csv.DictReader(io.StringIO(text)))
    else:
        rows = []
        for n, line in enumerate(text.splitlines(), start=1):
            if not line.strip():
                continue
            try:
                row = json.loads(line)
            except json.JSONDecodeError as e:
                raise ValueError(f"line {n}: invalid JSON ({e.msg})") from e
            if not isinstance(row, dict):
                raise ValueError(f"line {n}: each line must be a JSON object")
            rows.append(row)
    if not rows:
        raise ValueError("dataset is empty")
    if len(rows) > MAX_ROWS:
        raise ValueError(f"dataset has {len(rows)} rows; limit is {MAX_ROWS}")
    return rows


def _build(rows: List[Dict[str, Any]], report: _Report, text_field: str, image_field: Optional[str],
           id_field: str, resolve: Callable[[str], bytes], image_sink: Optional[ImageSink],
           max_image: int) -> ParsedDataset:
    keys = {k for row in rows for k in row.keys() if isinstance(k, str)}  # 행마다 입력 종류가 다를 수 있음
    use_text = text_field in keys
    use_image = bool(image_field) and image_field in keys
    if not use_text and not use_image:
        wanted = [f for f in (text_field, image_field) if f]
        raise ValueError(f"field {wanted} not found; available: {sorted(keys)}")

    report.rows = len(rows)
    items: List[Dict[str, Any]] = []
    seen: set = set()
    for n, row in enumerate(rows):
        raw_id = row.get(id_field)
        item_id = str(raw_id) if raw_id not in (None, "") else str(n)
        text = str(row.get(text_field) or "") if use_text else ""
        ref = str(row.get(image_field) or "").strip() if use_image else ""
        try:
            if item_id in seen:
                raise RowError("DUPLICATE_ID", f"id '{item_id}'가 앞 행과 중복됩니다")
            if not text.strip() and not ref:
                raise RowError("EMPTY_INPUT", "텍스트와 이미지가 모두 비어 있습니다")
            image = _image(resolve(ref), len(items), ref, image_sink, max_image) if ref else None
        except RowError as e:
            report.add(n + 1, item_id, e.code, str(e))
            continue
        seen.add(item_id)
        kind = "text_image" if text.strip() and image else ("image" if image else "text")
        items.append({"id": item_id, "input_kind": kind, "text": text if kind != "image" else None, "image": image})
    return ParsedDataset(items=items, report=report.build(items))


def _image(data: bytes, index: int, ref: str, sink: Optional[ImageSink], max_image: int) -> Dict[str, Any]:
    if len(data) > max_image:
        raise RowError("IMAGE_TOO_LARGE", f"이미지가 {len(data)} bytes로 한도 {max_image} bytes를 넘습니다")
    mime = sniff_mime(data)
    if mime is None:
        raise RowError("IMAGE_UNSUPPORTED_TYPE", "PNG·JPEG·WebP 이미지만 받습니다")
    return {
        "mime_type": mime,
        "bytes": len(data),
        "sha256": hashlib.sha256(data).hexdigest(),
        "source": "data-uri" if ref.startswith("data:") else ref,
        "file": sink(index, data, mime) if sink else None,
    }


def _decode_data_uri(ref: str, max_image: int) -> bytes:
    header, sep, payload = ref.partition(",")
    if not sep or not header.endswith(";base64"):
        raise RowError("IMAGE_INVALID_DATA", "data:<mime>;base64,<본문> 형식이 아닙니다")
    if len(payload) > (max_image // 3 + 1) * 4 + 4:
        raise RowError("IMAGE_TOO_LARGE", f"이미지가 한도 {max_image} bytes를 넘습니다")
    try:
        return base64.b64decode(payload, validate=True)
    except (binascii.Error, ValueError) as e:
        raise RowError("IMAGE_INVALID_DATA", f"Base64 본문을 읽을 수 없습니다: {e}") from e


def _parse_zip(raw: bytes, text_field: str, image_field: Optional[str], id_field: str,
               image_sink: Optional[ImageSink], max_image: int) -> ParsedDataset:
    try:
        archive = zipfile.ZipFile(io.BytesIO(raw))
    except zipfile.BadZipFile as e:
        raise ValueError(f"invalid zip file: {e}") from e
    with archive:
        infos = {}
        for info in archive.infolist():
            path = info.filename.replace("\\", "/")
            if info.is_dir() or path.startswith("__MACOSX/") or posixpath.basename(path).startswith("."):
                continue
            infos[path] = info
        if sum(i.file_size for i in infos.values()) > MAX_ZIP_UNCOMPRESSED:
            raise ValueError(f"zip contents exceed {MAX_ZIP_UNCOMPRESSED} bytes")
        manifests = [p for p in infos if p.lower().endswith(_MANIFEST_EXT)]
        if len(manifests) > 1:
            raise ValueError(f"zip must contain at most one .jsonl/.csv manifest; found {manifests}")

        def read_image(path: str) -> bytes:
            info = infos.get(path)
            if info is None:
                raise RowError("IMAGE_NOT_FOUND", f"ZIP 안에 '{path}' 파일이 없습니다")
            if info.file_size > max_image:
                raise RowError("IMAGE_TOO_LARGE", f"이미지가 {info.file_size} bytes로 한도 {max_image} bytes를 넘습니다")
            return archive.read(info)

        if manifests:
            manifest = manifests[0]
            base = posixpath.dirname(manifest)

            def resolve(ref: str) -> bytes:
                if ref.startswith("data:"):
                    return _decode_data_uri(ref, max_image)
                ref = ref.replace("\\", "/")
                if ref.startswith("/") or ".." in ref.split("/"):
                    raise RowError("IMAGE_NOT_FOUND", f"허용하지 않는 경로입니다: {ref}")
                path = posixpath.normpath(posixpath.join(base, ref)) if base else posixpath.normpath(ref)
                return read_image(path)

            report = _Report(format="zip")
            report.ignored_files = sum(1 for p in infos if p != manifest and not p.lower().endswith(_IMAGE_EXT))
            rows = _read_manifest(archive.read(infos[manifest]), manifest.lower())
            return _build(rows, report, text_field, image_field, id_field, resolve, image_sink, max_image)

        images = sorted(p for p in infos if p.lower().endswith(_IMAGE_EXT))
        if not images:
            raise ValueError("zip has no .jsonl/.csv manifest and no images")
        if len(images) > MAX_ROWS:
            raise ValueError(f"zip has {len(images)} images; limit is {MAX_ROWS}")
        report = _Report(format="zip", ignored_files=len(infos) - len(images))
        rows = [{"id": posixpath.splitext(p)[0], "image": p} for p in images]
        return _build(rows, report, "text", "image", "id", read_image, image_sink, max_image)
