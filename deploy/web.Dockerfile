# 화면: React 빌드 결과를 nginx가 내보내고 /api는 콘솔 서버로 넘긴다. 빌드 문맥은 저장소 루트
FROM node:24-slim AS build
WORKDIR /src/ethics-console/web
COPY ethics-console/web/package.json ethics-console/web/package-lock.json ./
RUN npm ci
# 화면은 엔진 API 타입을 서버 폴더에서 타입으로만 가져온다(번들에는 안 들어감)
COPY ethics-console/server/src/engine/ethics-api.ts /src/ethics-console/server/src/engine/ethics-api.ts
COPY ethics-console/web/ ./
RUN npm run build

FROM nginx:1.28-alpine
COPY deploy/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /src/ethics-console/web/dist /usr/share/nginx/html
EXPOSE 80
