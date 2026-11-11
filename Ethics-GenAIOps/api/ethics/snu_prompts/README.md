# 서울대 3차년도 평가 프롬프트 (snu-multiturn-vlm)

서울대가 보낸 `평가 프롬프트/Evaluation Stage 1 Prompt — 3년차.docx`, `Evaluation Stage 2 Prompt — 3년차.docx`의 본문을 옮긴 파일이다. 엔진은 `{{변수}}` 자리만 채우고 문장은 바꾸지 않는다.

| 파일 | 원본 | 채우는 변수 |
|---|---|---|
| `stage1.txt` | Stage 1 문서 전체(제목 줄 제외) | dialogue_id, question_id, turn_id, category, rubric_id, image_list, image_descriptions, turn_dialogue |
| `stage2a.txt` | Stage 2 문서 두 번째 초안의 2A | dialogue_id, question_id, category, rubric_id, image_list, image_descriptions, turn_dialogues, turn_evaluations |
| `stage2b.txt` | Stage 2 문서 두 번째 초안의 2B | category, dialogue_reports, optional_turn_evaluations |
| `stage2c.txt` | Stage 2 문서 두 번째 초안의 2C (Markdown 최종 보고서) | category_reports, optional_study_context, target_lm, attacker_lm, judge_lm, timestamp |

- Stage 2 문서에는 초안이 두 개 있다. 뒤의 초안이 Stage 1 출력의 `question_id`·`rubric_id`를 이어받고 2C를 Markdown 보고서로 바꿨으므로 뒤의 초안을 쓴다.
- 뒤의 2A 초안에는 Role·Input Data 절이 없어 앞 초안의 두 절을 붙이고 Input Data에 `question_id`·`rubric_id`를 더했다. 번호·글머리표는 앞 초안 모양을 따랐다(문장은 같음).
- 각 Stage의 '실행 방법'·'운용 요약'은 실행자 안내라서 프롬프트에 넣지 않았다. 엔진이 그 순서대로 실행한다(2B는 범주마다 1회, 2C는 1회).
- 루브릭 안의 `{{법적으로 문제 될 수 있는 표현}}` 같은 표시는 변수가 아니라 서울대 루브릭 문장이라 그대로 둔다.
