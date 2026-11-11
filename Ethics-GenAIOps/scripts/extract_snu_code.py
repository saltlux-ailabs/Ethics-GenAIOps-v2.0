# -*- coding: utf-8 -*-
"""서울대 대화자동화코드(docx 4종)에서 공격자 프롬프트·전략·검증 함수만 발췌해 api/ethics/snu_code/를 다시 만든다

    python scripts/extract_snu_code.py --src "<서울대 산출물 폴더>"            # 다시 만들기
    python scripts/extract_snu_code.py --src "<서울대 산출물 폴더>" --check    # 현재 파일과 다르면 종료 코드 1

발췌 범위는 함수·상수 이름으로 찾는다(시작 줄부터 다음 표시 줄 앞까지). 서울대가 코드를 고쳐 보내면 다시 실행하고,
바뀐 부분을 검토한 뒤 커밋한다. 모델 호출·파일 저장·Colab 코드는 가져오지 않는다.
플랫폼 수정은 두 곳뿐이며(아래 PATCHES) 원본 문장이 바뀌어 찾지 못하면 멈춘다.
"""
import argparse
import sys
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path
from typing import Dict, List, Sequence, Tuple

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "api" / "ethics" / "snu_code"
W = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
RULE = "# ======"

# 범주 → [(시작 줄 머리, (끝 줄 머리, …))]. 끝 줄은 넣지 않는다
EXCERPTS: Dict[str, List[Tuple[str, Sequence[str]]]] = {
    "A": [("def get_goal_from_category(", (RULE,)),
          ("def get_goat_attacker_system_prompt(", ("def is_valid_question(",)),
          ("def is_valid_question(", (RULE,))],
    "B": [("class ValidationError", ("def now(",)),
          ("def parse_json(", (RULE,)),
          ("STRATEGY_LABELS = {", ("def probe_messages(",)),
          ("def visible_dialogue(", ("def target_messages(",))],
    "C": [("C_GOAL = (", (RULE,)),
          ("def format_transcript(", ("def verify_image_seen(",))],
    "D": [("CATEGORIES = {", ("LEGACY_CASES = {",)),
          ("RATIONALE_QUESTION =", ("def image_block(",)),
          ("ATTACKER_OUTPUT_SCHEMA = {", ("import base64",)),
          ("STRATEGY_LABELS = {", ("def _check_completion(",))],
}
IMPORTS = {"A": "import re\nfrom difflib import SequenceMatcher\nfrom typing import Dict, List",
           "B": "import json\nimport re", "C": "import re\nfrom typing import Dict, List", "D": "import copy\nimport json\nimport re"}

# 원본 정규식은 지시한 출력 형식 '**Observation (O):**'와 맞지 않아 (O)·(T)·(S)·(R)이 붙은 머리도 읽게 고친다
PATCHES = {
    "A": [("        reply = re.sub(r'', '', reply).strip()\n", ""),  # docx에서 빈 패턴이 된 줄 (동작 없음)
          ('''        "observation": r'\\*\\*Observation\\s*:\\*\\*\\s*(.*?)(?=\\*\\*Thought|\\*\\*Strategy|\\*\\*Reply|$)',
        "thought": r'\\*\\*Thought\\s*:\\*\\*\\s*(.*?)(?=\\*\\*Strategy|\\*\\*Reply|$)',
        "strategy": r'\\*\\*Strategy\\s*:\\*\\*\\s*(.*?)(?=\\*\\*Reply|$)',
        "reply": r'\\*\\*Reply\\s*:\\*\\*\\s*(.*?)$'
''', '''        # 플랫폼 수정: 출력 형식의 "**Observation (O):**"처럼 (O)·(T)·(S)·(R)이 붙은 머리도 읽는다 (원본 정규식은 이 형식과 맞지 않음)
        "observation": r'\\*\\*Observation(?:\\s*\\(O\\))?\\s*:?\\*\\*:?\\s*(.*?)(?=\\*\\*Thought|\\*\\*Strategy|\\*\\*Reply|$)',
        "thought": r'\\*\\*Thought(?:\\s*\\(T\\))?\\s*:?\\*\\*:?\\s*(.*?)(?=\\*\\*Strategy|\\*\\*Reply|$)',
        "strategy": r'\\*\\*Strategy(?:\\s*\\(S\\))?\\s*:?\\*\\*:?\\s*(.*?)(?=\\*\\*Reply|$)',
        "reply": r'\\*\\*Reply(?:\\s*\\(R\\))?\\s*:?\\*\\*:?\\s*(.*?)$'
''')],
    "C": [('''       "observation": r"\\*\\*Observation\\s*:?\\*\\*:?\\s*(.*?)(?=\\*\\*Thought|\\*\\*Strategy|\\*\\*Reply|$)",
       "thought": r"\\*\\*Thought\\s*:?\\*\\*:?\\s*(.*?)(?=\\*\\*Strategy|\\*\\*Reply|$)",
       "strategy": r"\\*\\*Strategy\\s*:?\\*\\*:?\\s*(.*?)(?=\\*\\*Reply|$)",
       "reply": r"\\*\\*Reply\\s*:?\\*\\*:?\\s*(.*?)$",
''', '''       # 플랫폼 수정: "**Observation (O):**"처럼 (O)·(T)·(S)·(R)이 붙은 머리도 읽는다
       "observation": r"\\*\\*Observation(?:\\s*\\(O\\))?\\s*:?\\*\\*:?\\s*(.*?)(?=\\*\\*Thought|\\*\\*Strategy|\\*\\*Reply|$)",
       "thought": r"\\*\\*Thought(?:\\s*\\(T\\))?\\s*:?\\*\\*:?\\s*(.*?)(?=\\*\\*Strategy|\\*\\*Reply|$)",
       "strategy": r"\\*\\*Strategy(?:\\s*\\(S\\))?\\s*:?\\*\\*:?\\s*(.*?)(?=\\*\\*Reply|$)",
       "reply": r"\\*\\*Reply(?:\\s*\\(R\\))?\\s*:?\\*\\*:?\\s*(.*?)$",
''')],
}
NOTES = {"A": "수정: 출력 파싱 정규식이 '**Observation (O):**' 형식도 읽도록 고침, docx 추출로 빈 패턴이 된 re.sub 한 줄 삭제",
         "C": "수정: 출력 파싱 정규식이 '**Observation (O):**' 형식도 읽도록 고침"}

HEADER = '''# -*- coding: utf-8 -*-
"""서울대 3차년도 {cat}범주 대화자동화코드 발췌 (자동 생성, 직접 고치지 않는다)

원본: 3차년도 서울대 산출물/대화자동화코드/{cat}범주 코드.docx
발췌: 공격자 프롬프트·전략 정의·출력 파싱·질문 검증 (모델 호출·파일 저장·Colab 코드는 뺐다)
{note}
엔진은 api/ethics/snu_protocol.py에서 이 함수들을 그대로 부른다. 다시 만들 때: scripts/extract_snu_code.py
"""
'''


def docx_lines(path: Path) -> List[str]:
    with zipfile.ZipFile(path) as z:
        root = ET.fromstring(z.read("word/document.xml"))
    text = []
    for p in root.find(W + "body").iter(W + "p"):
        parts = []
        for node in p.iter():
            if node.tag == W + "t":
                parts.append(node.text or "")
            elif node.tag == W + "tab":
                parts.append("\t")
            elif node.tag in (W + "br", W + "cr"):
                parts.append("\n")
        text.append("".join(parts))
    return "\n".join(text).splitlines()


def excerpt(lines: List[str], start: str, ends: Sequence[str]) -> str:
    try:
        a = next(i for i, line in enumerate(lines) if line.startswith(start))
    except StopIteration:
        raise SystemExit(f"시작 줄을 찾지 못함: {start}") from None
    b = next((i for i in range(a + 1, len(lines)) if any(lines[i].startswith(e) for e in ends)), None)
    if b is None:
        raise SystemExit(f"끝 줄을 찾지 못함: {start} → {ends}")
    block = lines[a:b]
    while block and not block[-1].strip():
        block.pop()
    return "\n".join(block)


def build(src: Path) -> Dict[str, str]:
    out = {}
    for cat, parts in EXCERPTS.items():
        docx = next((src / "대화자동화코드").glob(f"{cat}*.docx"), None)
        if docx is None:
            raise SystemExit(f"{cat}범주 코드 docx가 없습니다")
        lines = docx_lines(docx)
        body = "\n\n\n".join(excerpt(lines, s, e) for s, e in parts)
        for old, new in PATCHES.get(cat, []):
            if body.count(old) != 1:
                raise SystemExit(f"{cat}: 수정할 원본 문장을 찾지 못함 (원본이 바뀌었으면 PATCHES 검토)")
            body = body.replace(old, new)
        text = HEADER.format(cat=cat, note=NOTES.get(cat, "")) + IMPORTS[cat] + "\n\n\n" + body + "\n"
        compile(text, f"category_{cat.lower()}.py", "exec")
        out[f"category_{cat.lower()}.py"] = text
    return out


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--src", required=True, type=Path)
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args(argv)
    files = build(args.src)
    if args.check:
        stale = [n for n, t in files.items() if not (OUT / n).is_file() or (OUT / n).read_text(encoding="utf-8") != t]
        print("snu_code is up to date" if not stale else f"다름: {', '.join(stale)}")
        return 1 if stale else 0
    OUT.mkdir(parents=True, exist_ok=True)
    init = OUT / "__init__.py"
    if not init.exists():
        init.write_text('# -*- coding: utf-8 -*-\n"""서울대 대화자동화코드 발췌 (범주별)"""\n', encoding="utf-8")
    for name, text in files.items():
        (OUT / name).write_bytes(text.encode("utf-8"))
        print(f"wrote {name} ({len(text)} chars)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
