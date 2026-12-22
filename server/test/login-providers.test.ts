import { createHash } from 'node:crypto';
import { Hono } from 'hono';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { koreanMobile, localAuth, type LocalAuthOptions } from '../local/local-auth.js';
import { buildSms } from '../src/sms.js';
import { makeTestDb } from './helpers.js';

const KEY = 'k';
const issuer = 'http://t/auth/v1';
const s256 = (v: string) => createHash('sha256').update(v).digest('base64url');
const hex = (v: string) => createHash('sha256').update(v).digest('hex');

describe('카카오·애플·휴대폰 로그인', () => {
  let t: Awaited<ReturnType<typeof makeTestDb>>;
  let app: Hono;
  let sent: { to: string; text: string }[];
  let clock: number;

  const build = (o: Partial<LocalAuthOptions>) => {
    app = new Hono();
    app.route('/auth/v1', localAuth({ pg: t.pg, issuer, jwtSecret: 'secret-secret-secret-secret-secret-12', publishableKey: KEY, clientIp: () => '1.1.1.1', now: () => clock, ...o }));
  };
  beforeEach(async () => {
    t = await makeTestDb();
    sent = [];
    clock = Date.now();
    build({});
  });
  afterEach(() => t.db.close());

  const post = (path: string, body: unknown, bearer?: string) =>
    app.request(`/auth/v1${path}`, { method: 'POST', headers: { apikey: KEY, 'content-type': 'application/json', ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) }, body: JSON.stringify(body) });
  const anon = async () => (await (await post('/signup', {})).json()) as { access_token: string; user: { id: string } };

  it('설정이 없으면 셋 다 꺼져 있다', async () => {
    expect((await post('/otp', { phone: '010-1234-5678' })).status).toBe(422);
    expect((await post('/token?grant_type=id_token', { provider: 'apple', id_token: 'x', nonce: 'n' })).status).toBe(422);
    expect((await app.request('/auth/v1/kakao/start?challenge=' + s256('v'))).status).toBe(422);
  });

  describe('휴대폰', () => {
    beforeEach(() => build({ sendSms: async (to, text) => void sent.push({ to, text }) }));
    const code = () => /(\d{6})/.exec(sent.at(-1)!.text)![1]!;
    const wrong = () => String((Number(code()) + 1) % 1_000_000).padStart(6, '0');
    const verify = (token: string, phone = '010-1234-5678', bearer?: string) => post('/verify', { type: 'sms', phone, token }, bearer);

    it('번호 형식: 한국 휴대폰만', () => {
      expect(koreanMobile('010-1234-5678')).toBe('+821012345678');
      expect(koreanMobile('+82 10-1234-5678')).toBe('+821012345678');
      expect(koreanMobile('+82 010 1234 5678')).toBe('+821012345678');
      for (const bad of ['02-123-4567', '+1 415 555 0100', '1588-0000', '', '010123']) expect(koreanMobile(bad)).toBeNull();
    });

    it('문자로 받은 번호로 로그인, 익명 계정에 이어 붙고, 다시 로그인해도 같은 사용자', async () => {
      const a = await anon();
      expect((await post('/otp', { phone: '010-1234-5678' })).status).toBe(200);
      expect(sent[0]!.to).toBe('+821012345678');
      const c = code();
      const s = await (await verify(c, undefined, a.access_token)).json();
      expect(s.user).toMatchObject({ id: a.user.id, is_anonymous: false, phone: '+821012345678', email: null });
      expect((await verify(c)).status).toBe(400); // 한 번만 쓸 수 있다
      clock += 61_000;
      await post('/otp', { phone: '+82 10-1234-5678' });
      expect((await (await verify(code())).json()).user.id).toBe(a.user.id);
      // 인증번호 원문은 DB 에 없다
      expect(JSON.stringify((await t.pg.query('select * from auth.phone_otps')).rows)).not.toContain(code());
    });

    it('5번 틀리면 맞는 번호도 거절, 5분이 지나면 만료', async () => {
      await post('/otp', { phone: '01012345678' });
      for (let i = 0; i < 5; i++) expect((await verify(wrong())).status).toBe(400);
      expect((await verify(code())).status).toBe(400);
      clock += 61_000;
      await post('/otp', { phone: '01012345678' });
      clock += 5 * 60_000 + 1000;
      expect((await verify(code())).status).toBe(400);
    });

    it('1분에 한 번, 하루 5번까지만 보낸다', async () => {
      expect((await post('/otp', { phone: '01012345678' })).status).toBe(200);
      expect((await post('/otp', { phone: '01012345678' })).status).toBe(429);
      for (let i = 0; i < 6; i++) {
        clock += 61_000;
        await post('/otp', { phone: '01012345678' });
      }
      expect(sent.length).toBe(5);
    });

    it('운영자가 SMS_LOGIN=1 로 켜야만 문자를 보낸다', () => {
      const env = { TWILIO_ACCOUNT_SID: 'a', TWILIO_AUTH_TOKEN: 'b', TWILIO_FROM_NUMBER: '+1' };
      expect(buildSms(env)).toBeUndefined();
      expect(buildSms({ ...env, SMS_LOGIN: '1' })).toBeTypeOf('function');
    });
  });

  describe('카카오', () => {
    let kakaoOk: boolean;
    beforeEach(() => {
      kakaoOk = true;
      build({
        kakao: {
          restKey: 'rest', redirectUri: 'https://s/auth/v1/kakao/callback',
          fetchImpl: (async (u: string | URL) => {
            if (String(u).includes('/oauth/token')) return kakaoOk ? Response.json({ access_token: 'at' }) : Response.json({ error: 'x' }, { status: 400 });
            return Response.json({ id: 777, kakao_account: { profile: { nickname: '민수' } } });
          }) as typeof fetch,
        },
      });
    });
    const go = async (verifier: string) => {
      const r = await app.request('/auth/v1/kakao/start?challenge=' + s256(verifier));
      expect(r.status).toBe(302);
      const u = new URL(r.headers.get('location')!);
      expect(u.host).toBe('kauth.kakao.com');
      return u.searchParams.get('state')!;
    };
    const callback = async (q: string) => new URL((await app.request('/auth/v1/kakao/callback?' + q)).headers.get('location')!);

    it('로그인 → 앱으로 돌아온 1회용 코드로 세션, 같은 카카오 계정은 같은 사용자', async () => {
      const back = await callback(`code=c&state=${await go('v1')}`);
      expect(back.protocol).toBe('aibiseo:');
      const code = back.searchParams.get('code')!;
      const s = await (await post('/token?grant_type=login_code', { code, verifier: 'v1' })).json();
      expect(s.user.is_anonymous).toBe(false);
      expect((await t.pg.query<{ display_name: string }>('select display_name from public.profiles where id = $1', [s.user.id])).rows[0]!.display_name).toBe('민수');
      expect((await post('/token?grant_type=login_code', { code, verifier: 'v1' })).status).toBe(400); // 다시 못 쓴다
      const again = (await callback(`code=c&state=${await go('v2')}`)).searchParams.get('code')!;
      expect((await (await post('/token?grant_type=login_code', { code: again, verifier: 'v2' })).json()).user.id).toBe(s.user.id);
    });

    it('다른 앱이 코드를 가로채도(verifier 없음), state 가 틀리거나 재사용돼도, 카카오가 거절해도 로그인되지 않는다', async () => {
      const state = await go('v');
      const code = (await callback(`code=c&state=${state}`)).searchParams.get('code')!;
      expect((await post('/token?grant_type=login_code', { code, verifier: 'other' })).status).toBe(400);
      expect((await callback(`code=c&state=${state}`)).searchParams.get('error')).toBe('expired');
      expect((await callback('code=c&state=nope')).searchParams.get('error')).toBe('expired');
      expect((await callback(`error=access_denied&state=${await go('v')}`)).searchParams.get('error')).toBe('cancelled');
      kakaoOk = false;
      expect((await callback(`code=c&state=${await go('v')}`)).searchParams.get('error')).toBe('kakao');
    });
  });

  it('애플: 서명·앱·nonce 를 확인하고, 구글 토큰을 애플로 속일 수 없다', async () => {
    const pair = await generateKeyPair('RS256');
    const jwks = createLocalJWKSet({ keys: [{ ...(await exportJWK(pair.publicKey)), kid: 'a', alg: 'RS256' }] });
    build({ appleClientIds: ['com.app'], appleKeys: jwks, googleClientIds: ['g'], googleKeys: jwks });
    const token = (iss: string, aud = 'com.app') =>
      new SignJWT({ nonce: hex('raw') }).setProtectedHeader({ alg: 'RS256', kid: 'a' }).setSubject('apple-1').setIssuer(iss).setAudience(aud).setIssuedAt().setExpirationTime('5m').sign(pair.privateKey);
    const sign = async (iss: string, nonce = 'raw', aud?: string) => post('/token?grant_type=id_token', { provider: 'apple', id_token: await token(iss, aud), nonce });
    const s = await (await sign('https://appleid.apple.com')).json();
    expect(s.user).toMatchObject({ is_anonymous: false, email: null });
    expect((await sign('https://accounts.google.com')).status).toBe(400);
    expect((await sign('https://appleid.apple.com', 'other')).status).toBe(400);
    expect((await sign('https://appleid.apple.com', 'raw', 'com.evil')).status).toBe(400);
  });
});
