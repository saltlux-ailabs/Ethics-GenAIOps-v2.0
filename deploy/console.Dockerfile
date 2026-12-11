# 콘솔 Node.js 서버(로그인·권한·화면 API → 엔진). 빌드 문맥은 저장소 루트
# TypeScript를 빌드 없이 Node 24가 바로 실행한다
FROM node:24-slim

WORKDIR /app
COPY ethics-console/server/package.json ethics-console/server/package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY ethics-console/server/ ./

# NODE_ENV와 AUTH_MODE는 docker-compose.yml이 정한다(기본 production + LUXIA 로그인)
USER node
EXPOSE 4000
HEALTHCHECK --interval=15s --timeout=5s --start-period=15s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:4000/api/health/live').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"
CMD ["node", "src/main.ts"]
