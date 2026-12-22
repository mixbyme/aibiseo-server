// 로컬 개발 서버: 내 Mac 하나로 DB(PGlite) + 익명 인증 + AI 비서 API 를 함께 띄운다.
//   npm run local
// 같은 와이파이의 iPhone 에서 http://<Mac 이름>.local:8787 로 접속한다.
// 운영 배포는 src/index.ts(Supabase Postgres + Supabase Auth)를 쓰고, 이 파일은 쓰지 않는다.
import { antSignedInChecker } from './ant-login.js';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { hostname, networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { serve } from '@hono/node-server';
import { getConnInfo } from '@hono/node-server/conninfo';
import { Hono } from 'hono';
import { z } from 'zod';
import { createApp } from '../src/app.js';
import { jwtVerifier } from '../src/auth.js';
import { buildAi } from '../src/ai/setup.js';
import { buildConnections, loadKeyBox } from '../src/connections/setup.js';
import { GoogleLinks } from '../src/google/service.js';
import { buildCalls } from '../src/calls/setup.js';
import { MacPhone } from '../src/calls/macphone.js';
import { homedir } from 'node:os';
import { attachRelay } from '../src/calls/ws.js';
import type { Server } from 'node:http';
import { localAuth } from './local-auth.js';
import { openPgliteDb } from './pglite-db.js';
import { openPostgresDb } from './postgres-db.js';
import { testMode } from '../src/usage.js';
import { buildSms } from '../src/sms.js';
import { relaxRunLimits } from '../src/team/orchestrator.js';
import { AppUpdates } from '../src/updates/service.js';
import * as repo from '../src/repo.js';
import { execFileSync } from 'node:child_process';

// 운영자 테스트용: 사용 한도 끄기(server/.env 의 UNLIMITED_TESTING=1)
if (process.env.UNLIMITED_TESTING === '1') {
  testMode.unlimited = true;
  relaxRunLimits();
}

const optionalString = z.preprocess((v) => (v === '' ? undefined : v), z.string().optional());
const optionalNumber = z.preprocess((v) => (v === '' || v === undefined ? undefined : v), z.coerce.number().positive().optional());

const env = z
  .object({
    PORT: z.coerce.number().int().default(8787),
    HOST: z.string().default('0.0.0.0'),
    LOCAL_DATA_DIR: z.string().default(join(import.meta.dirname, '..', '.local')),
    LOCAL_PUBLIC_HOST: optionalString,
    LOCAL_PUBLISHABLE_KEY: z.string().default('aibiseo-local-publishable-key'),
    // 클라우드 모드: DATABASE_URL 이 있으면 PGlite 대신 이 PostgreSQL 을 쓰고, 비밀 값은 파일 대신 환경 변수에서 읽는다.
    DATABASE_URL: optionalString,
    PUBLIC_BASE_URL: optionalString,
    JWT_SECRET: optionalString,
    SIDESTORE_KEY: optionalString,
    ANTHROPIC_API_KEY: optionalString,
    OPENAI_API_KEY: optionalString,
    OPENAI_MODEL: optionalString,
    GEMINI_API_KEY: optionalString,
    GOOGLE_IOS_CLIENT_ID: z.preprocess((v) => (v === '' ? undefined : v), z.string().regex(/^[0-9]+-[a-z0-9]+\.apps\.googleusercontent\.com$/, 'GOOGLE_IOS_CLIENT_ID 형식: 숫자-영문.apps.googleusercontent.com').optional()),
    /** Android 앱의 구글 로그인용 '웹 애플리케이션' 클라이언트 ID (비밀 아님) */
    GOOGLE_WEB_CLIENT_ID: z.preprocess((v) => (v === '' ? undefined : v), z.string().regex(/^[0-9]+-[a-z0-9]+\.apps\.googleusercontent\.com$/, 'GOOGLE_WEB_CLIENT_ID 형식: 숫자-영문.apps.googleusercontent.com').optional()),
    GEMINI_MODEL: optionalString,
    GEMINI_INPUT_USD_PER_MTOK: optionalNumber,
    GEMINI_OUTPUT_USD_PER_MTOK: optionalNumber,
    OPENAI_INPUT_USD_PER_MTOK: optionalNumber,
    OPENAI_OUTPUT_USD_PER_MTOK: optionalNumber,
    OPENAI_CACHED_INPUT_USD_PER_MTOK: optionalNumber,
  })
  .parse(process.env);

// 이 Mac 의 Bonjour 이름(예: 내맥.local). iPhone 이 같은 와이파이에서 이 이름으로 찾아온다.
const cloud = !!env.DATABASE_URL;
const host = env.LOCAL_PUBLIC_HOST ?? (hostname().endsWith('.local') ? hostname() : `${hostname()}.local`);
const publicUrl = cloud && env.PUBLIC_BASE_URL ? env.PUBLIC_BASE_URL.replace(/\/$/, '') : `http://${host}:${env.PORT}`;
const issuer = `${publicUrl}/auth/v1`;

// JWT 서명 비밀: 처음 실행할 때 만들어 이 Mac 에만 둔다(.local/ 는 Git 에 올라가지 않는다).
mkdirSync(env.LOCAL_DATA_DIR, { recursive: true });
const secretPath = join(env.LOCAL_DATA_DIR, 'jwt-secret');
if (!existsSync(secretPath)) {
  writeFileSync(secretPath, randomBytes(48).toString('base64url'), { mode: 0o600 });
}
chmodSync(secretPath, 0o600);
const jwtSecret = env.JWT_SECRET?.trim() || readFileSync(secretPath, 'utf8').trim();

const { db, pg, applied } = cloud ? await openPostgresDb(env.DATABASE_URL!, { max: Number(process.env.DATABASE_POOL_MAX) || 5 }) : await openPgliteDb(join(env.LOCAL_DATA_DIR, 'db'));
const { router, prices, providers } = buildAi({ ...env, anthropicSignedIn: antSignedInChecker() });
// Mac 전화(사용자 아이폰 번호): 같은 Mac 의 "AI 전화 도우미" 앱이 붙을 때 쓰는 비밀 키를 만들고, 도우미 설정 파일에 적어 둔다.
const macKeyPath = join(env.LOCAL_DATA_DIR, 'macphone-key');
if (!existsSync(macKeyPath)) writeFileSync(macKeyPath, randomBytes(24).toString('base64url'), { mode: 0o600 });
const macKey = readFileSync(macKeyPath, 'utf8').trim();
// (클라우드에서는 Mac 전화 도우미를 쓰지 않는다)
let macPhone: MacPhone | undefined;
if (!cloud) {
  const bridgeDir = join(homedir(), 'Library', 'Application Support', 'AIBiseoCallBridge');
  mkdirSync(bridgeDir, { recursive: true });
  writeFileSync(join(bridgeDir, 'config.json'), JSON.stringify({ server: `ws://127.0.0.1:${env.PORT}`, key: macKey }), { mode: 0o600 });
  macPhone = new MacPhone({ key: macKey, localBase: `ws://127.0.0.1:${env.PORT}` });
}
const calls = buildCalls(process.env, db, prices, router, macPhone);
macPhone?.bindStatus((id, params) => calls.onStatus(id, params));
const connections = buildConnections(process.env, db, env.LOCAL_DATA_DIR);
const keyBox = loadKeyBox(process.env, env.LOCAL_DATA_DIR);
const google = keyBox ? new GoogleLinks({ db, box: keyBox, clientId: env.GOOGLE_IOS_CLIENT_ID }) : undefined;

const clientIp = (c: Parameters<typeof getConnInfo>[0]) => getConnInfo(c).remote.address ?? 'unknown';

// 로그인 수단: 설정된 것만 켜진다(앱은 /config/auth 로 무엇이 켜졌는지 안다).
const kakaoLogin = process.env.KAKAO_LOGIN === '1' && process.env.KAKAO_REST_API_KEY
  ? { restKey: process.env.KAKAO_REST_API_KEY, clientSecret: process.env.KAKAO_CLIENT_SECRET || undefined, redirectUri: `${process.env.PUBLIC_BASE_URL?.replace(/\/$/, '') || publicUrl}/auth/v1/kakao/callback` }
  : undefined;
const appleIds = (process.env.APPLE_CLIENT_IDS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
const sendSms = buildSms(process.env);

const app = new Hono();
app.use('*', async (c, next) => {
  const started = Date.now();
  await next();
  console.log(`${c.req.method} ${c.req.path.replace(/^\/sidestore\/[^/]+/, '/sidestore/***')} → ${c.res.status} (${Date.now() - started}ms, ${clientIp(c)})`);
});
app.route(
  '/auth/v1',
  localAuth({ pg, issuer, jwtSecret, publishableKey: env.LOCAL_PUBLISHABLE_KEY, clientIp, googleClientIds: [env.GOOGLE_IOS_CLIENT_ID, env.GOOGLE_WEB_CLIENT_ID].filter((x): x is string => Boolean(x)), kakao: kakaoLogin, appleClientIds: appleIds, sendSms, beforeDelete: async (id) => { await google?.unlink(id); } }),
);
// 앱 자체 업데이트(무료 SideStore 방식): GitHub 저장소에서 Claude Code 가 고치고 IPA 를 만들면, SideStore 가 이 서버의 소스 주소로 받아 간다.
const updateKeyPath = join(env.LOCAL_DATA_DIR, 'sidestore-key');
if (!existsSync(updateKeyPath)) writeFileSync(updateKeyPath, randomBytes(18).toString('base64url'), { mode: 0o600 });
const sidestoreKey = env.SIDESTORE_KEY?.trim() || readFileSync(updateKeyPath, 'utf8').trim();
let ghToken: string | null = process.env.GITHUB_TOKEN || null;
const githubToken = () => {
  if (ghToken) return ghToken;
  try {
    ghToken = execFileSync('gh', ['auth', 'token'], { encoding: 'utf8', timeout: 5000 }).trim() || null; // 이 Mac 의 gh 로그인(파일에 저장하지 않음)
  } catch {
    ghToken = null;
  }
  return ghToken;
};
// 주인(앱 코드를 바꿀 수 있는 사람): APP_UPDATE_OWNERS(이메일). 없으면 로컬 서버라 구글로 로그인한 사용자가 한 명뿐일 때 그 사람.
const ownerEmails = (process.env.APP_UPDATE_OWNERS ?? '').split(',').map((e) => e.trim().toLowerCase()).filter(Boolean);
const googleUsers: { id: string; email: string }[] = (await pg.query<{ id: string; email: string }>('select id, lower(email) as email from auth.users where email is not null and not is_anonymous')).rows;
const owners = ownerEmails.length ? googleUsers.filter((u) => ownerEmails.includes(u.email)).map((u) => u.id) : googleUsers.length === 1 ? [googleUsers[0]!.id] : [];
const updates = new AppUpdates({
  db,
  repo: process.env.APP_UPDATE_REPO || 'mixbyme/aibiseo',
  token: githubToken,
  sourceKey: sidestoreKey,
  owners,
  bundleId: 'com.aibiseo.assistant.w4rb',
  enabled: process.env.APP_UPDATE_ENABLED === '1',
  report: async (userId, conversationId, text) => {
    if (!conversationId) return;
    await db.asUser(userId, async (q) => {
      if (!(await repo.conversationExists(q, conversationId))) return;
      await repo.addMessage(q, conversationId, 'assistant', text, 'app-update');
      await repo.touchConversation(q, conversationId);
    });
  },
});
updates.watch();
const sidestorePath = `/sidestore/${sidestoreKey}/source.json`;

app.route(
  '/',
  createApp({
    updates,
    updateSourcePath: sidestorePath,
    db,
    // 로컬 인증 서버가 발급한 HS256 토큰만 받는다(JWKS 는 쓰지 않는다).
    verify: jwtVerifier({ issuer, keys: async () => { throw new Error('로컬 모드는 HS256 만 사용'); }, hsSecret: jwtSecret }),
    router,
    prices,
    calls,
    connections,
    google,
    authConfig: { googleIosClientId: env.GOOGLE_IOS_CLIENT_ID, googleWebClientId: env.GOOGLE_WEB_CLIENT_ID, kakao: Boolean(kakaoLogin), apple: appleIds.length > 0, phone: Boolean(sendSms) },
    publicBaseUrl: process.env.PUBLIC_BASE_URL || undefined,
    kakaoRestKey: process.env.KAKAO_REST_API_KEY || undefined,
  }),
);

const lanIps = Object.values(networkInterfaces())
  .flat()
  .filter((i) => i && i.family === 'IPv4' && !i.internal)
  .map((i) => i!.address);

const server = serve({ fetch: app.fetch, port: env.PORT, hostname: env.HOST }, () => {
  console.log(
    [
      '',
      cloud ? '──────── AI 비서 클라우드 서버 ────────' : '──────── AI 비서 로컬 서버 ────────',
      `  앱에 넣을 서버 주소 : ${publicUrl}`,
      `  (같은 와이파이 IP)  : ${lanIps.map((ip) => `http://${ip}:${env.PORT}`).join(', ') || '없음'}`,
      `  인증(Supabase 대역) : ${publicUrl}  · 공개용 키: ${env.LOCAL_PUBLISHABLE_KEY}`,
      `  데이터 저장 위치    : ${env.LOCAL_DATA_DIR}`,
      `  새로 적용한 마이그레이션 : ${applied.length ? applied.join(', ') : '없음'}`,
      `  AI 대신 전화        : ${calls.available ? '사용 가능' : `꺼짐 — 필요: ${calls.missing().join(', ')}`}`,
      `  앱 업데이트(SideStore): ${updates.available ? `켜짐 · 주인 ${owners.length}명 · 소스 주소는 .local/sidestore-key 참고` : '꺼짐 (Claude 연결 후 APP_UPDATE_ENABLED=1 로 켬)'}`,
      `  사용 한도           : ${testMode.unlimited ? '무제한 (테스트 모드 — server/.env 의 UNLIMITED_TESTING=1)' : '기본 요금제 한도'}`,
      `  구글 로그인         : ${env.GOOGLE_IOS_CLIENT_ID ? '사용 가능' : '꺼짐 — server/.env 에 GOOGLE_IOS_CLIENT_ID 필요'}`,
      `  카카오·애플·휴대폰  : ${kakaoLogin ? '켜짐' : '꺼짐(KAKAO_REST_API_KEY, KAKAO_LOGIN=1)'} · ${appleIds.length ? '켜짐' : '꺼짐(APPLE_CLIENT_IDS)'} · ${sendSms ? '켜짐' : '꺼짐(TWILIO_*, SMS_LOGIN=1)'}`,
      `  지메일·구글 캘린더  : ${google?.available ? '연결 가능' : '꺼짐 — GOOGLE_IOS_CLIENT_ID 필요'}`,
      `  내 AI 계정 연결     : ${connections?.available ? 'OpenRouter 사용 가능' : '꺼짐 — 공개 https 주소(npm run public) 필요'}`,
      `  AI 공급자           : ${providers.length ? providers.join(', ') : '없음 — 터미널에서 `ant auth login` 하면 서버를 다시 켜지 않아도 바로 쓰여요 (또는 server/.env 에 ANTHROPIC_API_KEY)'}`,
      '──────────────────────────────────',
    ].join('\n'),
  );
});

attachRelay(server as Server, calls, undefined, macPhone);

const shutdown = () => {
  server.close();
  void db.close().finally(() => process.exit(0));
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
