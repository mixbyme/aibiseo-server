import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { jwtVerifier } from '../src/auth.js';
import { PriceBook } from '../src/ai/pricing.js';
import { AiRouter, defaultRoutes } from '../src/ai/router.js';
import { localAuth } from '../local/local-auth.js';
import { makeTestDb } from './helpers.js';

const issuer = 'http://test-mac.local:8787/auth/v1';
const secret = 'test-secret-test-secret-test-secret-1234';
const KEY = 'local-key';

describe('로컬 인증 서버 (Supabase 익명 로그인 대역)', () => {
  let t: Awaited<ReturnType<typeof makeTestDb>>;
  let app: Hono;

  beforeEach(async () => {
    t = await makeTestDb();
    app = new Hono();
    app.route('/auth/v1', localAuth({ pg: t.pg, issuer, jwtSecret: secret, publishableKey: KEY, clientIp: () => '1.2.3.4', signupsPerHourPerIp: 3 }));
    app.route(
      '/',
      createApp({
        db: t.db,
        verify: jwtVerifier({ issuer, keys: async () => { throw new Error('unused'); }, hsSecret: secret }),
        router: new AiRouter({}, defaultRoutes()),
        prices: new PriceBook(),
        log: () => {},
      }),
    );
  });
  afterEach(() => t.db.close());

  const post = (path: string, body: unknown, key = KEY) =>
    app.request(path, { method: 'POST', headers: { apikey: key, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const me = (token: string) => app.request('/v1/me', { headers: { authorization: `Bearer ${token}` } });

  it('익명 가입 → 받은 토큰으로 API 사용, 프로필이 기본 한도로 생긴다', async () => {
    const res = await post('/auth/v1/signup', {});
    expect(res.status).toBe(200);
    const s = await res.json();
    expect(s.user.is_anonymous).toBe(true);
    const r = await me(s.access_token);
    expect(r.status).toBe(200);
    const body = await r.json();
    expect(body.userId).toBe(s.user.id);
    expect(body.usage.dailyRequestLimit).toBe(100);
  });

  it('갱신 토큰은 한 번만 쓸 수 있고, 같은 사용자로 이어진다', async () => {
    const s = await (await post('/auth/v1/signup', {})).json();
    const r1 = await post('/auth/v1/token?grant_type=refresh_token', { refresh_token: s.refresh_token });
    expect(r1.status).toBe(200);
    const s2 = await r1.json();
    expect(s2.user.id).toBe(s.user.id);
    expect(s2.refresh_token).not.toBe(s.refresh_token);
    const again = await post('/auth/v1/token?grant_type=refresh_token', { refresh_token: s.refresh_token });
    expect(again.status).toBe(400);
    expect((await again.json()).error_code).toBe('refresh_token_not_found');
  });

  it('공개용 키가 틀리면 401, 이메일 가입은 받지 않는다', async () => {
    expect((await post('/auth/v1/signup', {}, 'wrong')).status).toBe(401);
    expect((await post('/auth/v1/signup', { email: 'a@b.c', password: 'x' })).status).toBe(422);
  });

  it('IP 당 가입 횟수를 제한한다', async () => {
    for (let i = 0; i < 3; i++) expect((await post('/auth/v1/signup', {})).status).toBe(200);
    expect((await post('/auth/v1/signup', {})).status).toBe(429);
  });

  it('다른 서명·다른 발급자의 토큰은 거절한다', async () => {
    const forged = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIwMDAwMDAwMC0wMDAwLTAwMDAtMDAwMC0wMDAwMDAwMDAwMDAiLCJyb2xlIjoiYXV0aGVudGljYXRlZCJ9.x';
    expect((await me(forged)).status).toBe(401);
  });

  it('익명 사용자끼리도 대화가 분리되고, AI 키가 없으면 503 으로 알려 준다', async () => {
    const a = await (await post('/auth/v1/signup', {})).json();
    const b = await (await post('/auth/v1/signup', {})).json();
    expect(a.user.id).not.toBe(b.user.id);
    const res = await app.request('/v1/chat', {
      method: 'POST',
      headers: { authorization: `Bearer ${a.access_token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ message: '안녕' }),
    });
    expect(res.status).toBe(503);
    expect((await res.json()).error.code).toBe('no_provider');
    const convs = await (await app.request('/v1/conversations', { headers: { authorization: `Bearer ${b.access_token}` } })).json();
    expect(convs.conversations).toEqual([]);
  });
});
