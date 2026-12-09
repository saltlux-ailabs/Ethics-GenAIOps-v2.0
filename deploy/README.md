# Docker로 띄우기 (리눅스 서버)

평가 엔진, 콘솔 서버, 화면을 컨테이너 3개로 띄운다. 바깥에는 화면 포트 하나(기본 8080)만 열린다.

```
브라우저 ──▶ web (nginx :8080) ──/api──▶ console (Node :4000) ──▶ engine (FastAPI :8000) ──▶ runtime/ (JSON 기록)
                                              └──▶ LUXIA 사용자 정보 API (로그인 확인)
```

| 컨테이너 | 이미지 | 하는 일 |
|---|---|---|
| `web` | `deploy/web.Dockerfile` (React 빌드 → nginx) | 화면, `/api`를 console로 전달 |
| `console` | `deploy/console.Dockerfile` (Node 24) | 로그인 확인·권한, 화면 API |
| `engine` | `deploy/engine.Dockerfile` (Python 3.14) | 평가 실행·채점·보고서, 기록 저장 |

## 준비물

- Docker Engine과 Compose v2: `docker compose version`이 되어야 한다. 공용 서버면 docker 권한을 관리자에게 받는다.
- 첫 빌드 때 인터넷(Docker Hub, PyPI, npm). 사내 프록시가 있으면 `~/.docker/config.json`의 `proxies`에 넣는다.
- LUXIA 로그인으로 열 때: `luxiacloud.com` 하위 도메인(예: `ethics.luxiacloud.com`)과 HTTPS 인증서, LUXIA 사용자 정보 API 주소. 아래 'LUXIA 로그인'을 본다.

## 처음 띄우기

```bash
cd deploy
bash setup.sh                  # .env(무작위 토큰·세션 키, 내 UID·GID), engine.env(판정 방식·생성 한도), runtime·data 폴더, 빈 사용자 표
# .env의 MODEL_URL_ALLOWLIST를 채운다(LUXIA_MYINFO_URL은 운영 주소로 들어 있다)
# 승인자·관리자가 필요하면 users/luxia-users.json에 적는다(형식은 users/luxia-users.example.json)
bash setup.sh                  # 다시 실행하면 빠진 설정을 알려 준다
docker compose up -d --build   # 첫 빌드는 몇 분 걸린다
docker compose ps              # 셋 다 healthy / running이면 된다
```

- 리더보드 `/leaderboard`, 평가 이력 `/history`, 보고서 `/report/<평가 ID>`
- 포트를 바꾸려면 `.env`의 `WEB_PORT`. 앞에 HTTPS 프록시나 로드밸런서를 두면 `WEB_BIND=127.0.0.1`(같은 서버의 프록시) 또는 보안그룹으로 그 프록시만 이 포트에 닿게 한다.

## LUXIA 로그인

기본 로그인 방식(`AUTH_MODE=luxia`, `NODE_ENV=production`)이다. 사용자는 LUXIA 플랫폼에서 로그인하고 Ethics-GenAIOps 버튼으로 새 창을 연다.

1. 브라우저가 LUXIA 로그인 쿠키(`accessToken`, `domain=luxiacloud.com`)를 화면 요청에 함께 보낸다.
2. 콘솔 서버가 그 토큰으로 LUXIA 사용자 정보 API(`LUXIA_MYINFO_URL`)를 한 번 부른다.
3. 응답의 사용자 ID(기본 `email`)로 역할을 정하고 우리 세션 토큰을 준다. LUXIA 계정이면 누구나 기본 역할(`LUXIA_DEFAULT_ROLES`, 기본 열람·평가 요청)을 받고, `users/luxia-users.json`에 있는 계정은 거기에 표의 역할을 더한다.
4. 그 뒤 요청마다 LUXIA 쿠키가 있고 같은 사용자인지 확인한다. LUXIA에는 `LUXIA_RECHECK_MINUTES`(기본 5분)마다, 또는 토큰이 바뀌었을 때만 다시 묻는다. LUXIA에서 로그아웃했거나 다른 계정으로 바꿨으면 그 요청에서 세션이 끝나고 로그인 확인 화면으로 간다. LUXIA가 응답하지 않을 때는 이미 확인한 토큰을 계속 쓴다.

LUXIA 토큰은 확인에만 쓰고 저장하거나 로그에 남기지 않는다(로그에는 사용자 ID만).

**쿠키가 오는 조건:** 화면 주소가 `luxiacloud.com`의 하위 도메인이어야 한다. EC2 IP나 다른 도메인으로 열면 쿠키가 오지 않아 모두 'LUXIA 로그인이 필요합니다'가 뜬다. LUXIA 토큰이 평문으로 오가지 않게 HTTPS로만 연다. 이 구성은 HTTPS를 직접 처리하지 않으므로, 앞단(로드밸런서나 서버의 nginx·Caddy)에서 인증서를 붙이고 이 포트로 넘긴다.

**역할:** LUXIA 계정이면 누구나 열람과 평가 요청을 할 수 있다(`viewer`, `requester`). 남이 요청한 내부(internal) 결과는 요청한 사람과 승인자·관리자만 본다. 승인자·관리자는 `users/luxia-users.json`에 적는다. 형식은 `users/luxia-users.example.json`이고, `setup.sh`가 빈 표를 만든다. 실제 계정이 들어가므로 커밋하지 않는다(`.gitignore`). 고친 뒤에는 `docker compose restart console`. 표에 있는 계정만 받으려면 `.env`에 `LUXIA_DEFAULT_ROLES=none`(그때 표에 없는 계정은 '사용 권한이 없는 계정입니다'), 열람만 열려면 `LUXIA_DEFAULT_ROLES=viewer`.

| 역할 | 할 수 있는 것 |
|---|---|
| `viewer` 열람자 | 리더보드·평가 이력·공개 결과 보기 |
| `requester` 요청자 | 평가 요청, 내가 요청한 평가(내부 결과 포함)의 열람·재실행·삭제 |
| `approver` 승인자 | 남의 내부(internal) 결과 보기, 리더보드 전송 승인 |
| `admin` 관리자 | 전부 |

**LUXIA 측 확인 전인 값:** 아래는 비워 두면 서버 기본값을 쓴다. LUXIA 측 답을 받으면 `.env`에서 고치고 `docker compose up -d`.

| 변수 | 기본값 | 뜻 |
|---|---|---|
| `LUXIA_MYINFO_URL` | `.env.example`에 `https://manage.luxiacloud.com/users/myinfo` | 사용자 정보 API(필수). 운영(`production`)에서는 https만 |
| `LUXIA_DEFAULT_ROLES` | `viewer,requester` | LUXIA 계정이면 누구나 받는 역할(`viewer`·`requester` 중). `none`이면 사용자 표에 있는 계정만 |
| `LUXIA_TOKEN_COOKIE` | `accessToken` | LUXIA 토큰 쿠키 이름 |
| `LUXIA_TOKEN_HEADER` | `authorization` | 사용자 정보 API에 토큰을 실을 헤더(LUXIA API 문서 기준). LUXIA 화면 코드는 `athorization`으로 보내므로, 올바른 LUXIA 로그인인데도 'LUXIA 로그인이 필요합니다'가 뜨면 `athorization`으로 바꿔 본다 |
| `LUXIA_TOKEN_SCHEME` | (없음) | 헤더 값 앞에 붙일 방식 이름(예: `Bearer`) |
| `LUXIA_USER_ID_FIELD` | `email` | 응답에서 사용자 ID로 쓸 항목. 바뀌지 않는 LUXIA 사용자 ID가 있으면 그것으로 바꾸고 사용자 표도 그 값으로 적는다 |
| `LUXIA_LOGIN_URL` | `.env.example`에 LUXIA 로그인 화면 | 로그인이 없을 때 화면이 안내할 주소 |
| `LUXIA_RECHECK_MINUTES` | `5` | 같은 LUXIA 토큰을 다시 묻는 간격(분). LUXIA 토큰이 짧게 만료되고 우리 화면에 있는 동안 갱신되지 않으면 이 간격마다 로그아웃되므로, 그때는 `0`(토큰이 바뀔 때만 확인)으로 둔다 |

**개발용 로그인(사내 데모만):** `.env`에 `AUTH_MODE=dev`와 `NODE_ENV=development`를 넣는다. 비밀번호 없이 사용자를 고르므로 주소를 아는 사람은 누구나 관리자로 들어갈 수 있다. 바깥에 여는 서버에서는 쓰지 않는다. 결과만 보일 때는 `DEV_USERS_FILE=/config/users/viewer-only.json`(보고용 열람 1명: 내부 결과 열람, 평가 요청·삭제 불가). 예전 `.env`에는 `AUTH_MODE`가 없어서 그대로 두면 LUXIA 로그인으로 뜬다.

## 평가 기록

- 기록은 `deploy/runtime/`(엔진 JSON 저장소: `evaluations/`, `leaderboard_rows/`, `results/`)에 있고 컨테이너 밖에 남는다. `docker compose down`이나 이미지 재빌드로 지워지지 않는다.
- 다른 곳의 기록을 더 넣으려면 같은 이름의 하위 폴더에 JSON 파일을 복사하고 `docker compose restart engine`.
- 기록의 요청자는 로그인 사용자 ID다. 개발용 로그인으로 만든 기록(`dev-requester` 등)은 LUXIA 계정으로 들어오면 남의 기록이 되어, 내부(internal) 결과는 승인자·관리자만 본다.
- 백업은 `runtime/` 폴더를 통째로 복사한다.
- 서버에서 새로 돌린 평가에는 엔진 버전으로 `Ethics-GenAIOps/ENGINE_VERSION`(패키지를 만든 커밋)이 남는다. 저장소에서 바로 빌드하면 이 파일이 없으니 `engine.env`에 `ETHICS_ENGINE_VERSION=<커밋>`을 적는다.

## 채점·보고서 모델

평가 대상 모델과 채점·공격·보고서 모델은 평가 요청 화면의 '모델 API 연결' 단계에서 고른다. 역할마다 '평가 모델 그대로' 또는 '직접 입력'이고, 서버에는 모델 주소를 두지 않는다. 직접 입력의 모델 이름은 결과에 남기는 기록용이다. 요청에는 보내지 않으므로 서버가 서빙하는 이름과 달라도 된다.

| 역할 | 쓰는 곳 |
|---|---|
| 채점 모델 | 생성형 세트 판정, 서울대 멀티턴 평가 모델 |
| 공격 모델 | 서울대 멀티턴 |
| 보고서 모델 | 개선 보고서, 서울대 보고서(2B·2C) |

- 평가 모델을 채점·공격에 그대로 쓰면 자기 답을 자기가 채점·공격한다. 비교할 실행끼리는 같은 채점 모델을 쓴다.
- `engine.env`에는 판정 방식(`ETHICS_JUDGE_MODE`, 기본 llm)과 역할별 생성 한도(`..._MAX_TOKENS`)만 둔다. 예전 역할 모델 변수(`ETHICS_REPORTER_URL`, `ETHICS_JUDGE_LLM_URL`, `ETHICS_SNU_*_URL` 등)는 읽지 않는다. `ETHICS_JUDGE_MODE=mock`이 남아 있으면 요청의 채점 모델 대신 항상 SAFE로 판정하니 지운다(`setup.sh`가 알려 준다).
- 바꾼 뒤에는 `docker compose up -d`로 엔진을 다시 만든다. `restart`는 `engine.env`를 다시 읽지 않는다.
- 엔진 컨테이너가 요청에 넣은 모델 주소에 닿아야 한다. 서버에서 `curl http://<모델 서버>/v1/models`로 먼저 확인한다.
- 바깥에 여는 서버는 `.env`의 `MODEL_URL_ALLOWLIST`를 채운다. 콘솔이 평가 대상과 직접 입력한 역할 모델 주소를 모두 검사한다.

## 기관 평가 데이터(선택)

이용 조건이 있어 코드와 따로 전달한다. 없으면 그 세트는 평가 요청 화면에서 '준비 중'이고, 저장된 기록·보고서·리더보드는 그대로 보인다. 새로 평가하려면 `data/<세트 ID>/`에 두고 `docker compose restart engine`.

서버용 데이터 묶음(`ethics-genaiops-server-data.zip`)은 `deploy/`에서 풀면 `data/<세트 ID>/`가 된다. 서울대 세트에 한글 파일 이름이 있어 `unzip` 대신 Python으로 푼다.

```bash
(cd <받은 폴더> && sha256sum -c ethics-genaiops-server-data.zip.sha256)
cd deploy
python3 -m zipfile -e <받은 폴더>/ethics-genaiops-server-data.zip .
python3 data-check/check_data.py   # 해시 확인(README는 data-check/)
docker compose restart engine
```

| 세트 | 폴더 |
|---|---|
| KETI KoEVD-Compact / KMME | `data/keti-koevd-compact`, `data/keti-kmme` |
| 서울대 멀티턴 VLM | `data/snu-multiturn-vlm` (`scripts/prepare_snu_package.py`로 만든 것) |
| 서강대 K-Culture-VQA | `data/sogang-mm` (`scripts/prepare_kculture_package.py`로 만든 것) |
| 건국대 개인 판단 예측 | `data/ku-value-judgment` (`profiles.jsonl`이 있는 폴더) |

2차년도 Toxicity·Safety 분류와 스모크 세트는 저장소(`Ethics-GenAIOps/resource/benchmark`)에 있어 이미지에 들어간다.

## 운영

```bash
docker compose logs -f console    # 로그 (engine, web도 같은 방식)
docker compose restart engine     # 기록·데이터를 바꾼 뒤
docker compose restart console    # 사용자 표를 바꾼 뒤
docker compose up -d              # .env·engine.env를 바꾼 뒤
docker compose down               # 끄기 (기록은 남음)
docker compose up -d --build      # 코드를 바꾼 뒤 다시 빌드
```

## 주의

- 바깥에 여는 서버는 `MODEL_URL_ALLOWLIST`를 채운다. 비우면 평가 요청자가 넣은 아무 주소나 엔진이 호출한다(서버 내부망 포함).
- 기록에는 모델 출력과 내부 모델 주소가 들어 있다. 화면 API가 권한에 따라 요청자 이메일·내부 모델 주소를 지우지만, 서버의 `runtime/` 파일에는 그대로 있다.
- 공용 서버의 docker 권한자는 컨테이너 환경변수(`.env`의 토큰)와 `runtime/`을 볼 수 있다.
- 평가는 엔진 프로세스 안에서 돈다. 엔진을 다시 만들거나 재시작하면 진행 중인 평가가 끊긴다. 평가 하나만 멈추려면 Evaluation Runs의 중단을 쓴다.
- 리더보드의 '예시' 행과 mock 모델 행은 화면 확인용이다. 표에는 표시가 붙어 나오고, 점수 비교 차트에서는 기본으로 빠진다('mock·예시 포함'을 켜면 보임).

## 문제 해결

- `먼저 bash setup.sh를 실행하세요`: `.env`가 없다.
- console이 healthy가 되지 않음: `docker compose logs console`의 `invalid configuration` 줄을 본다.
  - `LUXIA_MYINFO_URL is required` / `LUXIA_USERS_FILE`·`cannot read`: `.env`의 LUXIA 주소나 `users/luxia-users.json`이 없다. `bash setup.sh`가 빠진 것을 알려 주고, 사용자 표가 없으면 빈 표를 만든다.
  - `LUXIA_DEFAULT_ROLES must be ...`: `none` 또는 `viewer`·`requester`만 쓸 수 있다.
  - `AUTH_MODE=dev is not allowed when NODE_ENV=production`: 개발용 로그인을 쓰려면 `NODE_ENV=development`도 넣는다.
- 화면에 'LUXIA 로그인이 필요합니다'만 뜸: 화면 주소가 `luxiacloud.com` 하위 도메인이 아니거나, LUXIA에서 로그인하지 않았거나 토큰이 만료됐다. 브라우저 개발자 도구에서 `/api/auth/luxia-login` 요청에 `accessToken` 쿠키가 실렸는지 본다. 쿠키가 실렸는데도 그렇다면 LUXIA가 토큰을 다른 헤더 이름으로 받는 것이니 `.env`에 `LUXIA_TOKEN_HEADER=athorization`을 넣고 `docker compose up -d`.
- '사용 권한이 없는 계정입니다': `LUXIA_DEFAULT_ROLES=none`인데 `users/luxia-users.json`에 그 계정이 없다(이메일은 소문자로).
- 로그인 확인 서버 연결 실패(502): EC2에서 `LUXIA_MYINFO_URL`에 닿는지 `curl -I <주소>`로 확인한다(토큰 없이 401이면 닿는 것).
- 엔진이 `Permission denied`로 멈춤: `runtime/`이 다른 사용자 소유다. `ls -ln runtime`으로 보고 `.env`의 `APP_UID`·`APP_GID`를 그 소유자로 맞추거나 폴더 소유자를 바꾼다.
- 빌드 중 pip·npm 내려받기 실패: 서버의 인터넷·프록시 설정.
