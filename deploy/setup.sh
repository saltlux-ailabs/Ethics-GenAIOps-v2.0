#!/usr/bin/env bash
# 처음 한 번 실행한다: .env(무작위 서비스 토큰·세션 키, 현재 사용자 UID·GID), engine.env(판정 방식·생성 한도), runtime·data 폴더를 만든다.
# 이미 있는 .env·engine.env·사용자 표와 평가 기록은 건드리지 않는다. 다시 실행하면 로그인 설정에서 빠진 것을 알려 준다
set -euo pipefail
cd "$(dirname "$0")"

mkdir -p runtime/evaluations runtime/leaderboard_rows runtime/results data users

if [ -f .env ]; then
  echo ".env가 이미 있어 그대로 둡니다"
else
  rand() { head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n'; }
  sed -e "s/^ETHICS_SERVICE_TOKEN=.*/ETHICS_SERVICE_TOKEN=$(rand)/" \
      -e "s/^SESSION_SECRET=.*/SESSION_SECRET=$(rand)/" \
      -e "s/^APP_UID=.*/APP_UID=$(id -u)/" \
      -e "s/^APP_GID=.*/APP_GID=$(id -g)/" \
      .env.example > .env
  chmod 600 .env
  echo ".env를 만들었습니다 (UID $(id -u), GID $(id -g))"
fi

if [ -f engine.env ]; then
  echo "engine.env가 있어 그대로 둡니다"
  # 역할 모델 주소는 평가 요청에서 고른다. 예전 engine.env에 남은 변수는 엔진이 읽지 않는다
  old=$(grep -oE '^ETHICS_(REPORTER_(MODE|URL|MODEL|API_KEY|TIMEOUT|EXTRA_BODY)|JUDGE_LLM_(URL|MODEL|API_KEY|EXTRA_BODY)|SNU_(ATTACKER|JUDGE|REPORTER)_(MODE|URL|MODEL|API_KEY|TIMEOUT|EXTRA_BODY))=' engine.env | tr -d '=' | tr '\n' ' ' || true)
  if [ -n "$old" ]; then echo "참고: engine.env의 역할 모델 변수는 이제 쓰지 않습니다(평가 요청에서 고름). 지워도 됩니다: $old"; fi
  if grep -qE '^ETHICS_JUDGE_MODE=mock' engine.env; then
    echo "참고: engine.env가 ETHICS_JUDGE_MODE=mock이라 요청의 채점 모델 대신 항상 SAFE로 판정합니다. 이 줄을 지우면 llm"
  fi
else
  cp engine.env.example engine.env
  echo "engine.env를 만들었습니다"
fi

# .env 값 읽기(마지막 줄 우선, 따옴표 제거). docker-compose.yml과 같은 기본값을 쓴다
env_value() { grep -E "^$1=" .env | tail -n 1 | cut -d= -f2- | tr -d "\"'\r" || true; }
mode=$(env_value AUTH_MODE); mode=${mode:-luxia}
node_env=$(env_value NODE_ENV); node_env=${node_env:-production}
todo=()
if [ "$mode" = luxia ]; then
  [ -n "$(env_value LUXIA_MYINFO_URL)" ] || todo+=(".env의 LUXIA_MYINFO_URL을 채운다(LUXIA 사용자 정보 API, https)")
  users_file=$(env_value LUXIA_USERS_FILE); users_file=${users_file:-/config/users/luxia-users.json}
  default_roles=$(env_value LUXIA_DEFAULT_ROLES); default_roles=${default_roles:-viewer,requester}
  case "$users_file" in
    /config/users/*)
      local_users="users/${users_file#/config/users/}"
      if [ ! -f "$local_users" ] && [ "$default_roles" = none ]; then
        todo+=("$local_users를 만든다(LUXIA_DEFAULT_ROLES=none이라 표에 있는 계정만 들어온다. 형식은 users/luxia-users.example.json)")
      elif [ ! -f "$local_users" ]; then
        cat > "$local_users" <<'JSON'
{
  "_comment": "LUXIA 계정은 누구나 LUXIA_DEFAULT_ROLES(기본 viewer,requester)로 들어온다. 승인자·관리자처럼 더 필요한 사람만 적는다. 형식은 luxia-users.example.json",
  "users": []
}
JSON
        echo "$local_users를 빈 표로 만들었습니다(승인자·관리자가 필요하면 적고 docker compose restart console)"
      fi ;;
  esac
  echo "LUXIA 계정 기본 역할: $default_roles"
elif [ "$mode" = dev ]; then
  [ "$node_env" != production ] || todo+=("개발용 로그인은 .env에 NODE_ENV=development가 있어야 한다")
  echo "주의: 개발용 로그인(비밀번호 없음)입니다. 사내망 밖에 열지 마세요"
else
  todo+=(".env의 AUTH_MODE는 luxia 또는 dev여야 한다 (지금: $mode)")
fi
[ -n "$(env_value MODEL_URL_ALLOWLIST)" ] || echo "참고: MODEL_URL_ALLOWLIST가 비어 있어 평가 대상·역할 모델 주소를 제한하지 않습니다"

echo "로그인: $mode (NODE_ENV=$node_env)"
echo "평가 기록: $(find runtime/evaluations -name '*.json' | wc -l)건"
echo "평가 데이터: $(find data -mindepth 1 -maxdepth 1 -type d -printf '%f ' 2>/dev/null)"
if [ ${#todo[@]} -gt 0 ]; then
  echo "띄우기 전에 할 일 (그대로 띄우면 콘솔 서버가 시작하지 않습니다):"
  printf '  - %s\n' "${todo[@]}"
else
  echo "다음: docker compose up -d --build"
fi
