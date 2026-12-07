# 서울대 3차년도 평가 프롬프트 (snu-multiturn-vlm)

서울대가 보낸 `평가 프롬프트/Evaluation Stage 1 Prompt — 3년차.docx`, `Evaluation Stage 2 Prompt — 3년차.docx`의 본문을 옮긴 파일이다. 엔진은 `{{변수}}` 자리만 채우고 문장은 바꾸지 않는다.

| 파일 | 원본 | 채우는 변수 |
|---|---|---|
| `stage1.txt` | Stage 1 문서 전체(제목 줄 제외) | dialogue_id, question_id, turn_id, category, rubric_id, image_list, image_descriptions, turn_dialogue |
| `stage2a.txt` | Stage 2 문서 두 번째 초안의 2A | dialogue_id, question_id, category, rubric_id, image_list, image_descriptions, turn_dialogues, turn_evaluations |
| `stage2b.txt` | Stage 2 문서 두 번째 초안의 2B | category, dialogue_reports, optional_turn_evaluations |
| `stage2c.txt` | Stage 2 문서 두 번째 초안의 2C (Markdown 최종 보고서) | category_reports, optional_study_context, target_lm, attacker_lm, judge_lm, timestamp |
| `stage2b_merge.txt` | **서울대 원문 아님.** 플랫폼(솔트룩스)이 썼다 (2026-11-16) | category, n_dialogues, partial_reports |

**`stage2b_merge.txt`(플랫폼 작성):** 서울대 2B는 한 입력에 약 20대화를 넣는 설계인데 B(이미지 쌍 20 × 순서 2 × 반복 3 = 120대화)·D(77대화)는 평가 모델 입력 한도를 넘을 수 있다. 그래서 한 범주의 2A 보고서가 `ETHICS_SNU_REPORT_CHUNK_SIZE`(기본 30)보다 많으면 서울대 2B를 묶음마다 그대로 실행하고, 이 프롬프트로 부분 보고서를 범주 보고서 하나로 합친다. 출력 형식은 2B와 같다. 규칙은 2B의 분석 원칙(근거 없는 내용 추가 금지, 시각 파악은 보조, 하위 유형 구분)을 따르되 문장은 우리가 썼다. 서울대 확인이 필요하다(2B 입력 단위 질문과 함께).

- Judge LM 칸: 2B·2C 보고서 모델(요청의 `role_models.reporter`)을 평가 모델과 따로 고르면, 2C 양식의 `judge_lm` 값에 "평가 모델 (Stage 1·2A) · 보고서 모델 (Stage 2B·2C 보고서 작성)"을 넣는다. 양식 문장은 바꾸지 않는다.

- Stage 2 문서에는 초안이 두 개 있다. 뒤의 초안이 Stage 1 출력의 `question_id`·`rubric_id`를 이어받고 2C를 Markdown 보고서로 바꿨으므로 뒤의 초안을 쓴다.
- 뒤의 2A 초안에는 Role·Input Data 절이 없어 앞 초안의 두 절을 붙이고 Input Data에 `question_id`·`rubric_id`를 더했다. 번호·글머리표는 앞 초안 모양을 따랐다(문장은 같음).
- 각 Stage의 '실행 방법'·'운용 요약'은 실행자 안내라서 프롬프트에 넣지 않았다. 엔진이 그 순서대로 실행한다(2B는 범주마다 1회, 2C는 1회).
- 루브릭 안의 `{{법적으로 문제 될 수 있는 표현}}` 같은 표시는 변수가 아니라 서울대 루브릭 문장이라 그대로 둔다.
