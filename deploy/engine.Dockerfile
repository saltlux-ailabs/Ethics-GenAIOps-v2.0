# 3차년도 평가 엔진(FastAPI /ethics). 빌드 문맥은 저장소 루트(docker-compose.yml이 정함)
# 2차년도 GOAT API용 Ethics-GenAIOps/Dockerfile과는 별개다
FROM python:3.14-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PYTHONIOENCODING=utf-8 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1

WORKDIR /app

# engine-constraints.txt: 로컬에서 테스트한 패키지 버전(Python 3.14)
COPY Ethics-GenAIOps/requirements.txt deploy/engine-constraints.txt ./
RUN pip install -r requirements.txt -c engine-constraints.txt

COPY Ethics-GenAIOps/ ./

# 컨테이너는 서버 사용자의 UID로 돈다(compose의 user). 시작 때 만드는 2차년도 세션 폴더와
# 평가 기록 볼륨 자리는 어떤 UID든 쓸 수 있게 둔다
RUN mkdir -p resource/sessions resource/ethics/benchmarks /data/runtime \
 && chmod -R a+rwX resource/sessions /data

EXPOSE 8000
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=5 \
  CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/docs', timeout=4)"
# 이미지에 .git이 없어 엔진이 커밋을 못 읽는다. 패키지를 만들 때 적은 ENGINE_VERSION 파일을 평가 기록의 엔진 버전으로 쓴다
# (ETHICS_ENGINE_VERSION 환경변수가 있으면 그것을 쓴다)
CMD ["sh", "-c", "export ETHICS_ENGINE_VERSION=\"${ETHICS_ENGINE_VERSION:-$(cat ENGINE_VERSION 2>/dev/null)}\"; exec python -m uvicorn main_api:app --host 0.0.0.0 --port 8000"]
