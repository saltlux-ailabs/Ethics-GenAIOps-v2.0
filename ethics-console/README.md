# ethics-console

LUXIA Ethics 콘솔(3차년도 Ethics-GenAIOps 통합)의 Node.js 서버와 React 화면. 평가 규칙·채점·공개 정책은 평가 엔진(`../Ethics-GenAIOps`, FastAPI `/ethics`)에만 두고, 이 저장소는 로그인·권한·업로드·승인 흐름과 화면을 맡는다.

```
React 화면(web/)  ──HTTP──▶  Node.js 서버(server/)  ──서비스 토큰──▶  평가 엔진 /ethics  ──▶  MongoDB
```

| 폴더 | 상태 (2026-10-30) |
|---|---|
| `server/` | N-1 골격, N-2 엔진 클라이언트, N-3 임시 인증·역할, N-4 화면용 API(레지스트리·리더보드·평가) 완료. N-5 결과 JSON 제출·N-6 승인 흐름은 2026-11-15 콘솔에서 제거(엔진 `/ethics/results` API는 남음) |
| `web/` | 공통 셸·로그인(개발용 사용자 고르기 또는 LUXIA 로그인 확인), ETH-01 리더보드, ETH-02 평가 요청, ETH-03 평가 이력, ETH-04 리포트. 연동 점검(`/history/checks`)은 2026-11-26 제거. ETH-07 결과 제출·검토는 2026-11-15 제거. ETH-05는 "준비 중" 화면. 다이퀘스트 Router·DataOps 연동은 2026-11-03 제거 |

개발 계획: `C:/SaltLux/사회윤리/output/LUXIA_프론트·백엔드_개발계획_20261030.md` 단계 2.

## server 실행

Node 24 이상. TypeScript를 빌드 없이 Node가 바로 실행한다(타입 제거 방식이라 `enum`·생성자 매개변수 속성은 쓰지 않는다).

```bash
cd server
npm ci
cp .env.example .env      # ENGINE_URL, ETHICS_SERVICE_TOKEN(엔진과 같은 값) 설정
npm run dev               # http://127.0.0.1:4000
npm run check             # 타입 검사 + 엔진 타입 최신 여부 + 테스트
```

엔진은 `../Ethics-GenAIOps`에서 `ETHICS_SERVICE_TOKEN`을 같게 두고 `uvicorn main_api:app --port 8000`으로 띄운다.

## web 실행

React 18 + Vite + TypeScript, React Router, TanStack Query. UI 라이브러리 없이 프로토타입 Version 6의 색 토큰·클래스(`web/src/styles.css`)를 쓴다. LUXIA 디자인 시스템을 받으면 이 파일을 바꾼다.

```bash
cd web
npm ci
npm run dev       # http://127.0.0.1:5173, /api는 콘솔 서버(CONSOLE_SERVER_URL, 기본 http://127.0.0.1:4000)로
npm run check     # 타입 검사 + 화면 테스트(vitest, jsdom)
npm run build     # dist/ (git 제외)
```

- 엔진 타입은 `server/src/engine/ethics-api.ts`를 타입으로만 가져온다(번들에 들어가지 않음).
- 화면은 서버 응답을 그대로 표시하고 점수·규칙을 다시 계산하지 않는다. 행을 어느 구역·순서로 보일지만 `web/src/lib/leaderboard.ts`에서 정한다.
- 로그인 토큰(dev·luxia 같음)은 sessionStorage(탭을 닫으면 사라짐), 저장소를 못 쓰면 메모리에 둔다.

## server API (현재)

| 경로 | 로그인 | 내용 |
|---|---|---|
| `GET /api/health/live` | 불필요 | 프로세스 확인 |
| `GET /api/health` | 불필요 | 엔진(`/ethics/modules`로 연결·서비스 토큰 확인)과 MongoDB 상태. 하나라도 실패하면 503 `degraded` |
| `GET /api/auth/mode` | 불필요 | `{ mode: "dev" \| "luxia", loginUrl }`. 화면이 어떤 로그인을 쓸지 정한다 |
| `GET /api/auth/dev-users` | 불필요 | (dev만) 임시 인증에서 고를 수 있는 개발용 사용자 |
| `POST /api/auth/dev-login` | 불필요 | (dev만) `{ "userId" }` → `{ token, expiresAt, user }`. 이후 `Authorization: Bearer <token>` |
| `POST /api/auth/luxia-login` | 불필요 | (luxia만) 본문 없음. LUXIA 토큰 쿠키를 확인해 `{ token, expiresAt, user }`. 쿠키 없음·만료 401 `luxia_login_required`, 사용자 표에 없음 403, LUXIA 장애 502. 이후 로그인이 필요한 요청(luxia)은 LUXIA 쿠키도 매번 확인해 없거나 다른 사용자면 401 `luxia_login_required` |
| `GET /api/me` | 필요 | 사용자·역할·권한 목록 |
| `GET /api/modules` | `registry:read` | 엔진 모듈 연동 상태를 그대로 전달 |
| `GET /api/benchmarks?modality=&include_hidden=` | `registry:read` (숨긴 세트는 `registry:hidden`) | 평가 세트 레지스트리 |
| `GET /api/leaderboard?modality=&source_type=` | `leaderboard:read` | `{ rows, sources }`. ethics_v3 행(엔진). `internal:read`가 없으면 공개 행만, 요청자 이메일·모델 주소를 지운다. 2차년도 지표 행은 `sources.legacy.status = not_connected` |
| `GET /api/evaluations?mine=true` | `evaluation:read` | 평가 이력. internal은 요청자 본인과 `internal:read`만 |
| `POST /api/evaluations` | `evaluation:request` | 엔진 `EvaluationRequest` 그대로. 요청자는 로그인 사용자로 기록. `push_leaderboard`는 `result:review` 필요, 모델 주소는 `MODEL_URL_ALLOWLIST` 확인. `baseline_result_id`는 볼 수 있는 평가만(아니면 404), 내부 기준선은 내부 평가에만(아니면 400) |
| `GET /api/evaluations/:id` | `evaluation:read` | 단계별 상태(세트·모델·개선 기법 요약 포함). 볼 수 없는 평가는 404. 요청자 본인·`internal:read`가 아니면 `requested_by`를 지움 |
| `POST /api/evaluations/:id/retry` | `evaluation:request` | 요청자 본인 또는 관리자. `{ skip_module, api_key }` |
| `POST /api/evaluations/:id/snu-report` | `evaluation:request` | [서울대] 끝난 평가의 2B·2C 보고서만 다시 쓰기(202). 요청자 본인 또는 관리자. 진행은 리포트의 `report_job` |
| `DELETE /api/evaluations/:id` | `evaluation:request` | 요청자 본인 또는 관리자. 이력·리더보드에서 빠지고 문서에는 삭제 표시만 남김. 실행 중·다른 평가의 기준선·외부 전송 결과는 엔진 409 그대로 |
| `GET /api/evaluations/:id/report` | `evaluation:read` | 리포트. 같은 pair 행도 행마다 공개범위 적용, 다른 사람에게는 이메일·내부 모델 주소를 지움 |
| `GET /api/evaluations/:id/raw` | `evaluation:read` | 원시 실행 기록. 요청자 본인과 `internal:read`만(아니면 403) |
| `GET /api/evaluations/:id/items` · `/users` · `/keti-items` | `evaluation:read` | 건국대 문항·사용자별, KETI 문항별. 엔진이 받는 질의 키만 전달 |

오류는 모두 `{ "error": { "code", "message", "requestId", "details?" } }` 형식이고, 응답 헤더 `x-request-id`가 `requestId`와 같다.

## 설계 메모

- **엔진 호출 (`src/engine/client.ts`):** 경로·입력·응답 타입은 엔진의 `docs/openapi.ethics.json`에서 만든 `src/engine/ethics-api.ts`를 따른다. 엔진 API가 바뀌면 `npm run gen:engine`으로 다시 만들고, `npm run check:engine`이 차이를 잡는다.
  - 모든 호출에 `X-Ethics-Service-Token`, 사용자 요청이면 `X-Ethics-Actor`(로그인 사용자 ID)를 붙인다.
  - 조회(GET)만 연결 실패·시간 초과·502/503/504에서 재시도한다(`ENGINE_GET_RETRIES`). POST는 재시도하지 않는다.
  - 엔진의 4xx(검증 실패·없음·충돌)는 상태와 `detail`을 그대로 넘긴다. 엔진 401/403은 502 `engine_auth_failed`, 5xx는 502 `engine_error`(내부 메시지는 숨김), 연결 실패는 503, 시간 초과는 504.
- **임시 인증 (`AUTH_MODE=dev`, 결정 D-3):** `dev-users.json`의 사용자를 골라 로그인한다(비밀번호 없음). 토큰은 `SESSION_SECRET`으로 서명하고, 역할은 요청마다 사용자 목록에서 다시 읽는다. `NODE_ENV=production`에서는 dev 인증으로 시작하지 않는다.
- **LUXIA 로그인 (`AUTH_MODE=luxia`, `src/auth/luxia.ts`, LUXIA 측 명세 확인 전 골격):** 사용자는 LUXIA에서 로그인하고 플랫폼 버튼으로 새 창을 연다. 화면이 `POST /api/auth/luxia-login`을 부르면 서버가 `accessToken` 쿠키(우리 서비스가 `*.luxiacloud.com` 하위 도메인일 때 함께 옴)로 LUXIA 사용자 정보 API(`LUXIA_MYINFO_URL`)를 한 번 부르고, 사용자 ID를 `LUXIA_USERS_FILE` 표에서 찾아 우리 세션 토큰을 준다. 그 뒤 요청은 dev와 같다. LUXIA 토큰은 저장·기록하지 않고, 서명 비밀키와 refreshToken은 받지 않는다. 헤더 이름·형식과 사용자 ID 항목은 환경변수로 바꾼다(`.env.example`). 로컬 확인은 `npm run mock:luxia`(토큰 `mock:<이메일>`).
  - **세션 중 재확인:** 로그인 뒤에도 서버는 로그인이 필요한 요청마다 LUXIA 쿠키가 있고 세션 사용자와 같은 사용자의 것인지 본다(`LuxiaIdentity`). 같은 토큰의 LUXIA 답은 `LUXIA_RECHECK_MINUTES`(기본 5분) 동안 믿고, 지나거나 토큰이 바뀌면 LUXIA에 다시 묻는다(토큰은 SHA-256 해시로만 캐시). LUXIA 장애(502) 때는 이미 확인한 토큰을 예전 답으로 통과시키고 한 간격 뒤에 다시 묻는다(요청마다 물으면 장애 동안 요청이 시간 초과만큼 늦어진다). 웹은 지금 세션 토큰으로 보낸 요청이 401이면 로그아웃하고(동시에 온 401·예전 토큰의 늦은 401은 무시), 로그인 화면이 `luxia-login`을 다시 부른다. 그래서 LUXIA 계정을 바꾸면 사용자는 누르던 화면으로 새 계정으로 들어간다. LUXIA 액세스 토큰 수명이 짧고(예시 200초·3600초) 우리 화면에 있는 동안 갱신되지 않으면 0보다 큰 값은 사용자를 계속 로그아웃시키므로, 그때는 0(같은 토큰은 다시 묻지 않음)으로 둔다.
- **역할·권한 (`src/auth/roles.ts`, 개발 초안):** 열람자·요청자·승인자·관리자. 기능별 허용 역할 표 하나로 관리하고, 관리자는 모든 권한을 가진다. 공개범위 `internal` 결과는 본인과 `internal:read`(승인자·관리자)만 본다(COM-04). LUXIA 권한 체계를 받으면 표를 맞춘다.
- **경로는 기본 로그인 필요.** 로그인 전에 열어야 하는 경로만 route config에 `public: true`를 둔다.
- **MongoDB:** `MONGODB_URI`가 있으면 헬스체크에서 ping한다. 감사 로그·승인 이력 저장(N-6·N-7)은 아직 없다.

## 다음 작업 (단계 2 나머지)

- N-4 남은 것: 2차년도 지표 행 병합(Leaderboard API 목록 조회 규격 필요), 내려받기(`predictions`·`keti-predictions` 파일 응답 전달)
- N-5 남은 것: 증빙 파일 보관(RS-06, P1). 엔진 `attachments`는 파일명·URL만 받으므로 파일 저장소를 콘솔에 둘지 정해야 함
- N-6 남은 것: 반려 사유 알림(RS-04), 승인·반려 이력은 N-7 감사 로그로
- N-7 감사 로그(MongoDB), N-8 계약 테스트 확대
