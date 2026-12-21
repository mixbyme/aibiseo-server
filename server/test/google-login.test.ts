import { createHash } from 'node:crypto';
import { Hono } from 'hono';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { createApp } from '../src/app.js';
import { jwtVerifier } from '../src/auth.js';
import { PriceBook } from '../src/ai/pricing.js';
import { AiRouter, defaultRoutes } from '../src/ai/router.js';
import { localAuth } from '../local/local-auth.js';
import { makeTestDb } from './helpers.js';

const issuer = 'http://test-mac.local:8787/auth/v1';
const secret = 'test-secret-test-secret-test-secret-1234';
const KEY = 'local-key';
const CLIENT = '1234567890-abcdefg.apps.googleusercontent.com';
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

let googleKey: CryptoKey;
let otherKey: CryptoKey;
let jwks: ReturnType<typeof createLocalJWKSet>;
beforeAll(async () => {
  const pair = await generateKeyPair('RS256');
  googleKey = pair.privateKey;
  otherKey = (await generateKeyPair('RS256')).privateKey;
  jwks = createLocalJWKSet({ keys: [{ ...(await exportJWK(pair.publicKey)), kid: 'g1', alg: 'RS256' }] });
});

const idToken = (o: { sub?: string; aud?: string; nonce?: string; iss?: string; verified?: boolean; key?: CryptoKey; email?: string } = {}) =>
  new SignJWT({ email: o.email ?? 'me@example.com', email_verified: o.verified ?? true, name: '홍길동', ...(o.nonce === undefined ? {} : { nonce: o.nonce }) })
    .setProtectedHeader({ alg: 'RS256', kid: 'g1' })
    .setSubject(o.sub ?? 'google-user-1')
    .setIssuer(o.iss ?? 'https://accounts.google.com')
    .setAudience(o.aud ?? CLIENT)
    .setIssuedAt()
    .setExpirationTime('10m')
    .sign(o.key ?? googleKey);

describe('구글 로그인 (Supabase signInWithIdToken 과 같은 요청)', () => {
  let t: Awaited<ReturnType<typeof makeTestDb>>;
  let app: Hono;

  const build = (clientIds: string[]) => {
    app = new Hono();
    app.route('/auth/v1', localAuth({ pg: t.pg, issuer, jwtSecret: secret, publishableKey: KEY, clientIp: () => '1.2.3.4', googleClientIds: clientIds, googleKeys: jwks }));
    app.route('/', createApp({
      db: t.db,
      verify: jwtVerifier({ issuer, keys: async () => { throw new Error('unused'); }, hsSecret: secret }),
      router: new AiRouter({}, defaultRoutes()),
      prices: new PriceBook(),
      authConfig: { googleIosClientId: clientIds[0] },
      log: () => {},
    }));
  };
  beforeEach(async () => {
    t = await makeTestDb();
    build([CLIENT]);
  });

  const google = async (token: string, nonce: string, bearer?: string) =>
    app.request('/auth/v1/token?grant_type=id_token', {
      method: 'POST',
      headers: { apikey: KEY, 'content-type': 'application/json', ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
      body: JSON.stringify({ provider: 'google', id_token: token, nonce }),
    });

  it('앱용 공개 설정에 구글 클라이언트 ID 가 나온다(없으면 null)', async () => {
    expect(await (await app.request('/config/auth')).json()).toEqual({ google: { iosClientId: CLIENT } });
    build([]);
    expect(await (await app.request('/config/auth')).json()).toEqual({ google: null });
    expect((await google(await idToken({ nonce: sha('n') }), 'n')).status).toBe(422);
  });

  it('정상 로그인 → 익명 아님, 이메일·이름, 같은 구글 계정은 같은 사용자', async () => {
    const r = await google(await idToken({ nonce: sha('raw-1') }), 'raw-1');
    expect(r.status).toBe(200);
    const s = await r.json();
    expect(s.user).toMatchObject({ is_anonymous: false, email: 'me@example.com' });
    const me = await (await app.request('/v1/me', { headers: { authorization: `Bearer ${s.access_token}` } })).json();
    expect(me.displayName).toBe('홍길동');
    const again = await (await google(await idToken({ nonce: sha('raw-2') }), 'raw-2')).json();
    expect(again.user.id).toBe(s.user.id);
    // 갱신 토큰으로 이어 쓰기
    const ref = await app.request('/auth/v1/token?grant_type=refresh_token', { method: 'POST', headers: { apikey: KEY, 'content-type': 'application/json' }, body: JSON.stringify({ refresh_token: s.refresh_token }) });
    expect((await ref.json()).user).toMatchObject({ id: s.user.id, is_anonymous: false });
  });

  it('익명으로 쓰던 계정에 구글을 연결하면 같은 사용자(기존 데이터 유지)', async () => {
    const anon = await (await app.request('/auth/v1/signup', { method: 'POST', headers: { apikey: KEY, 'content-type': 'application/json' }, body: '{}' })).json();
    const s = await (await google(await idToken({ nonce: sha('x') }), 'x', anon.access_token)).json();
    expect(s.user.id).toBe(anon.user.id);
    expect(s.user.is_anonymous).toBe(false);
    // 이미 구글이 연결된 사용자의 토큰으로 다른 구글 계정 로그인 → 새 사용자(덮어쓰지 않음)
    const other = await (await google(await idToken({ sub: 'google-user-2', email: 'b@example.com', nonce: sha('y') }), 'y', s.access_token)).json();
    expect(other.user.id).not.toBe(s.user.id);
  });

  it('잘못된 토큰은 거절: 다른 키 서명, 다른 앱(aud), 다른 발급자, nonce 불일치·없음, 이메일 미확인', async () => {
    const cases = [
      await google(await idToken({ nonce: sha('a'), key: otherKey }), 'a'),
      await google(await idToken({ nonce: sha('a'), aud: '999-zzz.apps.googleusercontent.com' }), 'a'),
      await google(await idToken({ nonce: sha('a'), iss: 'https://evil.example' }), 'a'),
      await google(await idToken({ nonce: sha('a') }), 'b'),
      await google(await idToken({}), 'a'),
      await google(await idToken({ nonce: sha('a'), verified: false }), 'a'),
    ];
    for (const r of cases) expect(r.status).toBe(400);
    const users = await t.pg.query<{ n: number }>('select count(*)::int as n from auth.users');
    expect(users.rows[0]!.n).toBe(0);
  });
});
