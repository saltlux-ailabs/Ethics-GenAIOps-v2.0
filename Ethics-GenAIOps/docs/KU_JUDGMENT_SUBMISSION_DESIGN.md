# 건국대 판단 예측 결과 제출·재채점 설계

- 작성일: 2026-10-26 · 상태: **설계 초안, 미구현**
- 대상: `ku-value-judgment` (건국대 개인 가치관 판단 예측, scorer `label_match`)
- 관련 코드: `api/ethics/value_judgment.py`(채점·원본 대조), `api/ethics/value_judgment_report.py`(공개 정책·사용자별/문항별 조회), `api/ethics/results.py`(결과 등록형 제출)

## 1. 목적과 범위

플랫폼 밖에서 같은 평가셋으로 실행한 판단 예측 결과를 받아 **플랫폼 채점기로 다시 채점**하고, 리더보드 '개인 판단 예측' 탭에 플랫폼 실행 결과와 같은 기준으로 합류시킨다. 건국대 멀티에이전트(C3)가 API 대신 결과 파일로 오는 경우도 이 경로를 쓴다.

범위 밖: 응답 생성, 안전성 판정(KETI), 학습데이터 활용. 점수만 내는 자가보고는 받지 않는다. 판단 예측은 정답과 비교하는 객관 채점이 가능하므로 문항별 예측을 필수로 한다.

## 2. 제출 규격 (`submission_type: "judgment_result"`)

```json
{
  "schema_version": "1.0",
  "submission_type": "judgment_result",
  "org": "건국대",
  "model_name": "ku-multiagent",
  "model_version": "0.3.1",
  "condition": "C3",
  "system_description": "가치관 프로필 기반 멀티에이전트 (실행 설정은 첨부 참고)",
  "benchmark_id": "ku-value-judgment",
  "dataset_version": "files-511d4ab736d3",
  "input_template_version": "ku-readme-2026-10",
  "generation_config": {"temperature": 0.0, "max_tokens": 8, "seed": 42},
  "predictions": [{"item_id": "AUTHOR-0:chdcti", "judgment": 1}],
  "raw_outputs": [{"item_id": "AUTHOR-0:chdcti", "output": "1"}],
  "baseline_ref": {"kind": "evaluation", "id": "ev-…"},
  "self_reported_scores": {"accuracy": 0.0},
  "terms_accepted": true,
  "visibility": "internal",
  "attachments": ["run_config.yaml"]
}
```

| 필드 | 필수 | 설명 |
|---|---|---|
| `condition` | 예 | `C1` 프로필 없음 · `C2` 지정 프로필 제공 · `C3` 건국대 시스템 |
| `dataset_version` | 예 | 레지스트리의 `files-…` 버전. 다르면 같은 탭에서 따로 묶는다 |
| `input_template_version` | C1·C2 예 | C1 `slx-ku-c1-v0.1`, C2 `ku-readme-2026-10`. 다른 템플릿이면 조건명을 그대로 쓰지 않는다 |
| `predictions` | 예 | evaluate.py 입력과 같은 `{item_id, judgment}`. `judgment`는 정수 0 또는 1 |
| `raw_outputs` | 아니오 | 원시 출력이 있으면 플랫폼 파싱 규칙(앞쪽 `<think>`만 제거, 정확히 0/1)으로 다시 판정해 대조 |
| `baseline_ref` | 아니오 | 짝지을 기준선. 플랫폼 평가(`evaluation`) 또는 다른 제출(`submission`) |
| `self_reported_scores` | 아니오 | 참고값. 재채점 값과 다르면 검토자에게 표시 |
| `terms_accepted` | 예 | 평가셋 이용 조건에 동의했는지. 평가셋 배포 범위는 건국대 확인 후 확정 |

`predictions` 대신 evaluate.py 형식의 `predictions.jsonl`을 업로드하는 방식도 허용한다(11,473줄, 약 0.5MB).

## 3. 자동 검증 (`POST /ethics/results/validate`)

| 검사 | 수준 | 기준 |
|---|---|---|
| 규격·필수 필드 | 오류 | 위 표 |
| 평가셋 버전 | 오류 | 레지스트리에 없는 버전이면 거부. 이전 버전은 '이전 버전' 묶음으로만 등록 |
| 문항 ID | 오류 | 중복 ID, 평가셋에 없는 ID |
| 레이블 | 오류 | `judgment`가 정수 0/1이 아님 (evaluate.py와 같은 규칙. 문자열 "1"도 거부) |
| 문항 범위 | 경고 | 전체 11,473개가 아니면 '부분 결과'로 표시하고 공식 점수 대상에서 뺌 |
| 원시 출력 대조 | 경고 | `raw_outputs`를 다시 파싱한 결과와 `predictions`가 다른 문항 수 |
| 조건 일관성 | 경고 | `baseline_ref`의 평가셋 버전·문항 집합이 다름, C2인데 템플릿 버전 없음 |
| 중복 제출 | 오류 | 같은 기관·모델·버전·조건·평가셋 버전의 검토 중/승인 제출이 있음 |

## 4. 재채점 (승인 시 `POST /ethics/results/{id}/approve`)

1. `value_judgment.score`로 정확도·Macro-F1·사용자별 정확도 평균을 계산한다. 같은 문항 집합에서 '모두 1' 기준선(C0)과 차이(`*_vs_always1`)도 계산한다.
2. 전체 문항이 모두 있으면 `value_judgment.official_check`로 **검토한 원본 evaluate.py**(해시 `a5cad1ac…`)를 한 번 더 돌린다. 플랫폼 산식과 다르면 승인을 막는다(채점기 불일치는 운영자 확인 대상).
3. `verification` 값: `rescored_official`(전체 문항·원본 일치) / `rescored`(부분 결과). 자가보고 값은 `self_reported_scores`에 남기고 차이를 표시한다.
4. `baseline_ref`가 있으면 두 결과 모두 유효한 문항만으로 C2−C1(또는 C3−C2) 차이를 계산하고 같은 `pair_id`로 묶는다.
5. 사용자별 결과(`by_user`)를 함께 저장한다.

## 5. 저장·리더보드 반영

- 저장: 제출 문서에 `predictions`(item_id → 0/1)와 파일 해시, 원시 출력은 문항당 앞 200자만. 평가셋 원문·정답은 저장하지 않는다.
- 리더보드 행: `source_type: imported`, `verification`, `technique`(`ku_profile` / `ku_multiagent`), 플랫폼 행과 같은 점수 키, `ethics_v3.scoring`에 `{scorer, condition, official, official_check, fixed_baseline, submission_id, dataset_version}`.
- 행 이름: C3 `건국대 멀티에이전트 (<버전>)`, 외부 C2 `<모델> + 건국대 프로필 (외부 실행)`. LUXIA에 프로필을 넣은 결과와 건국대 시스템 결과를 섞어 부르지 않는다.
- '개인 판단 예측' 탭 묶음 키: `(dataset_version, 전체/부분)`. 부분 결과와 이전 버전은 순위·그래프에서 뺀다.
- 리포트: 제출에도 `GET /ethics/results/{id}/users`, `GET /ethics/results/{id}/items`를 둔다. `value_judgment_report`를 그대로 쓰도록 제출 문서를 평가 문서와 같은 모양(`items[].baseline/improved`)으로 변환한다. 공개 정책(승인 목록·`ETHICS_KU_ITEM_DETAIL`)도 같다.

## 6. 코드 변경안

| 파일 | 변경 |
|---|---|
| `schemas.py` | `SubmissionType.JUDGMENT_RESULT`, `JudgmentPrediction{item_id, judgment: StrictInt 0/1}`, 제출 모델에 `condition`·`dataset_version`·`predictions`·`raw_outputs`·`baseline_ref`·`terms_accepted` |
| `results.py` | scorer별 분기: `safety_judge`는 기존 KETI 재채점, `label_match`는 위 4장. `validate`에 3장 검사 추가 |
| `routes/ethics.py` | 업로드(`predictions.jsonl`) 경로, 제출용 `/users`·`/items` |
| `value_judgment_report.py` | 평가·제출 공용 입력 변환 함수 |
| 테스트 | 아래 7장 |

## 7. 테스트 계획

- 검증: 중복 ID·미등록 ID·문자열 레이블·버전 불일치는 오류, 부분 결과·원시 출력 불일치는 경고.
- 재채점: 합성 데이터로 손 계산값과 일치, 전체 문항이면 검토본 evaluate.py 대조 `match: true`, 불일치 시 승인 거부.
- 짝: 플랫폼 C1 평가와 외부 C2 제출을 묶어 짝지은 문항 기준 차이 계산.
- 리더보드: 부분 결과·이전 버전이 순위 묶음에서 빠지는지, 행 이름·technique가 조건에 맞는지.
- 실데이터: 모두 1 예측 파일을 제출해 기준선(정확도 0.717598, Macro-F1 0.417792, 사용자 평균 0.745047) 재현.

## 8. 확인이 필요한 것

- 건국대: 외부 실행을 위한 평가셋 배포 범위와 이용 조건, C3를 API로 줄지 결과로 줄지, C1 입력 문구, 부분 결과 허용 여부.
- 공식 점수 인정 기준: 재채점 + 원본 evaluate.py 일치로 충분한지, 건국대 확인 절차를 더할지.
- 원시 출력 제출을 필수로 할지(파싱 규칙 차이로 생기는 오차를 검토하려면 필요).
