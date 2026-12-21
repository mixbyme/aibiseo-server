# 운영 배포용 이미지 (Supabase Postgres + Supabase Auth). 로컬 개발 서버(local/)는 포함하지 않는다.
# 키는 이미지에 넣지 않고, 배포 플랫폼의 환경 변수(비밀)로 준다.
FROM node:24-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8787
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY assets ./assets
COPY package.json ./
USER node
EXPOSE 8787
CMD ["node", "dist/index.js"]
