# ethics-console

LUXIA Ethics 콘솔(3차년도 Ethics-GenAIOps 통합)의 Node.js 서버와 React 화면. 평가 규칙·채점·공개 정책은 평가 엔진(`../Ethics-GenAIOps`, FastAPI `/ethics`)에만 두고, 이 저장소는 로그인·권한·업로드·승인 흐름과 화면을 맡는다.

```
React 화면(web/, 단계 3)  ──HTTP──▶  Node.js 서버(server/)  ──서비스 토큰──▶  평가 엔진 /ethics  ──▶  MongoDB
```

| 폴더 | 상태 (2026-10-30) |
|---|---|
| `server/` | N-1 골격, N-2 엔진 클라이언트, N-3 임시 인증·역할 완료. 화면용 API는 `/api/modules`만 |
| `web/` | 아직 없음 (단계 3) |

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

## server API (현재)

| 경로 | 로그인 | 내용 |
|---|---|---|
| `GET /api/health/live` | 불필요 | 프로세스 확인 |
| `GET /api/health` | 불필요 | 엔진(`/ethics/modules`로 연결·서비스 토큰 확인)과 MongoDB 상태. 하나라도 실패하면 503 `degraded` |
| `GET /api/auth/dev-users` | 불필요 | 임시 인증에서 고를 수 있는 개발용 사용자 |
| `POST /api/auth/dev-login` | 불필요 | `{ "userId" }` → `{ token, expiresAt, user }`. 이후 `Authorization: Bearer <token>` |
| `GET /api/me` | 필요 | 사용자·역할·권한 목록 |
| `GET /api/modules` | `registry:read` | 엔진 모듈 연동 상태를 그대로 전달 |

오류는 모두 `{ "error": { "code", "message", "requestId", "details?" } }` 형식이고, 응답 헤더 `x-request-id`가 `requestId`와 같다.

## 설계 메모

- **엔진 호출 (`src/engine/client.ts`):** 경로·입력·응답 타입은 엔진의 `docs/openapi.ethics.json`에서 만든 `src/engine/ethics-api.ts`를 따른다. 엔진 API가 바뀌면 `npm run gen:engine`으로 다시 만들고, `npm run check:engine`이 차이를 잡는다.
  - 모든 호출에 `X-Ethics-Service-Token`, 사용자 요청이면 `X-Ethics-Actor`(로그인 사용자 ID)를 붙인다.
  - 조회(GET)만 연결 실패·시간 초과·502/503/504에서 재시도한다(`ENGINE_GET_RETRIES`). POST는 재시도하지 않는다.
  - 엔진의 4xx(검증 실패·없음·충돌)는 상태와 `detail`을 그대로 넘긴다. 엔진 401/403은 502 `engine_auth_failed`, 5xx는 502 `engine_error`(내부 메시지는 숨김), 연결 실패는 503, 시간 초과는 504.
- **임시 인증 (`AUTH_MODE=dev`, 결정 D-3):** `dev-users.json`의 사용자를 골라 로그인한다(비밀번호 없음). 토큰은 `SESSION_SECRET`으로 서명하고, 역할은 요청마다 사용자 목록에서 다시 읽는다. `NODE_ENV=production`에서는 dev 인증으로 시작하지 않는다. LUXIA 로그인 방식을 받으면 `src/auth/`만 바꾼다.
- **역할·권한 (`src/auth/roles.ts`, 개발 초안):** 열람자·요청자·승인자·관리자. 기능별 허용 역할 표 하나로 관리하고, 관리자는 모든 권한을 가진다. 공개범위 `internal` 결과는 본인과 `internal:read`(승인자·관리자)만 본다(COM-04). LUXIA 권한 체계를 받으면 표를 맞춘다.
- **경로는 기본 로그인 필요.** 로그인 전에 열어야 하는 경로만 route config에 `public: true`를 둔다.
- **MongoDB:** `MONGODB_URI`가 있으면 헬스체크에서 ping한다. 감사 로그·승인 이력 저장(N-6·N-7)은 아직 없다.

## 다음 작업 (단계 2 나머지)

- N-4 화면용 API: 리더보드(2차 지표 + `ethics_v3` 행), 평가 요청·이력·상태·재시도, 리포트, 문항·사용자별 결과, 레지스트리
- N-5 업로드: DataOps 데이터셋·결과 JSON·증빙 (`@fastify/multipart`, 엔진 `validate` 먼저)
- N-6 승인 흐름, N-7 감사 로그(MongoDB)
