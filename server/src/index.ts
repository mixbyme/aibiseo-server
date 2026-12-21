// 운영(클라우드) 서버 진입점: Supabase Postgres + Supabase Auth.
// 로컬 개발은 local/main.ts (npm run local) 를 쓴다.
import { serve } from '@hono/node-server';
import { createApp } from './app.js';
import { supabaseVerifier } from './auth.js';
import { loadConfig } from './config.js';
import { postgresDb } from './db.js';
import { buildAi } from './ai/setup.js';
import { buildConnections, loadKeyBox } from './connections/setup.js';
import { GoogleLinks } from './google/service.js';
import { buildCalls } from './calls/setup.js';
import { attachRelay } from './calls/ws.js';
import type { Server } from 'node:http';
import { testMode } from './usage.js';
import { relaxRunLimits } from './team/orchestrator.js';

// 운영자 테스트용: 사용 한도 끄기(server/.env 의 UNLIMITED_TESTING=1)
if (process.env.UNLIMITED_TESTING === '1') {
  testMode.unlimited = true;
  relaxRunLimits();
}

const config = loadConfig();
const db = postgresDb(config.DATABASE_URL);
const { router, prices } = buildAi(config);
const calls = buildCalls(process.env, db, prices, router);
const connections = buildConnections(process.env, db);
const keyBox = loadKeyBox(process.env);
const google = keyBox ? new GoogleLinks({ db, box: keyBox, clientId: process.env.GOOGLE_IOS_CLIENT_ID || undefined }) : undefined;

const app = createApp({
  db,
  verify: supabaseVerifier(config.SUPABASE_URL, config.SUPABASE_JWT_SECRET),
  router,
  prices,
  calls,
  connections,
  google,
  authConfig: { googleIosClientId: process.env.GOOGLE_IOS_CLIENT_ID || undefined },
  publicBaseUrl: process.env.PUBLIC_BASE_URL || undefined,
  kakaoRestKey: process.env.KAKAO_REST_API_KEY || undefined,
});

const server = serve({ fetch: app.fetch, port: config.PORT, hostname: config.HOST }, (info) => {
  console.log(`AI 비서 서버 실행 중: http://${info.address}:${info.port}`);
  console.log(calls.available ? 'AI 대신 전화: 사용 가능' : `AI 대신 전화: 꺼짐 (필요: ${calls.missing().join(', ')})`);
});
attachRelay(server as Server, calls);

const shutdown = () => {
  server.close();
  void db.close().finally(() => process.exit(0));
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
