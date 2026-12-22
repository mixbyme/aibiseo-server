import { createHash, createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import type { PgLike } from './postgres-db.js';
import { Hono, type Context } from 'hono';
import { createRemoteJWKSet, jwtVerify, SignJWT, type JWTVerifyGetKey } from 'jose';

/**
 * 로컬 개발 전용 인증 서버. Supabase Auth 의 익명 로그인과 같은 주소·요청·응답 모양을 흉내 낸다.
 *   POST /auth/v1/signup                         (본문 {})  → 익명 사용자 + 세션
 *   POST /auth/v1/token?grant_type=refresh_token (본문 {refresh_token}) → 새 세션(갱신 토큰 교체)
 *   POST /auth/v1/token?grant_type=id_token      (본문 {provider:'google', id_token, nonce}) → 구글 로그인
 *        Supabase 의 signInWithIdToken 과 같은 요청. 구글 서명·대상(클라이언트 ID)·nonce 를 확인한다.
 *        익명 사용자의 토큰을 Authorization 에 같이 보내면 그 계정에 구글을 연결해 기존 대화를 그대로 이어 쓴다.
 *        애플도 같은 요청(provider:'apple')이다.
 *   GET  /auth/v1/kakao/start?challenge=…        → 카카오 로그인 화면. 끝나면 aibiseo://login?code=… 로 앱에 돌아온다.
 *   POST /auth/v1/token?grant_type=login_code    (본문 {code, verifier}) → 카카오 로그인 마무리(PKCE)
 *   POST /auth/v1/otp {phone}, /auth/v1/verify {type:'sms', phone, token} → 휴대폰 번호 로그인(Supabase 와 같은 모양)
 * 그래서 앱은 Supabase 주소만 바꾸면 로컬 ↔ 실제 Supabase 를 오갈 수 있다.
 * access token 은 Supabase 와 같은 클레임(sub, role=authenticated, aud=authenticated, iss=<URL>/auth/v1)의 HS256 JWT.
 */
export interface LocalAuthOptions {
  pg: PgLike;
  issuer: string; // 예: http://내Mac.local:8787/auth/v1
  jwtSecret: string;
  publishableKey: string; // 앱이 apikey 헤더로 보내는 공개용 키(비밀 아님)
  clientIp: (c: Context) => string;
  accessTtlSeconds?: number;
  signupsPerHourPerIp?: number;
  /** 구글 로그인을 허용할 OAuth 클라이언트 ID(id_token 의 aud). 비어 있으면 구글 로그인 꺼짐. */
  googleClientIds?: string[];
  /** 테스트용: 구글 공개 키. 기본은 https://www.googleapis.com/oauth2/v3/certs */
  googleKeys?: JWTVerifyGetKey;
  /** 애플 로그인을 허용할 앱(번들 ID). 비어 있으면 꺼짐. */
  appleClientIds?: string[];
  appleKeys?: JWTVerifyGetKey;
  /** 카카오 로그인. redirectUri 는 카카오 개발자 콘솔에 등록한 주소와 같아야 한다. */
  kakao?: { restKey: string; clientSecret?: string; redirectUri: string; fetchImpl?: typeof fetch };
  /** 휴대폰 인증번호 문자 보내기. 없으면 휴대폰 로그인 꺼짐. */
  /** 카카오 계정 상태 변경 웹훅(연결 해제) 서명 확인용 공개 키. 테스트에서 바꾼다. */
  kakaoKeys?: JWTVerifyGetKey;
  /** 계정을 지우기 직전에 할 일(구글 권한 거두기 등). 실패해도 삭제는 계속한다. */
  beforeDelete?: (userId: string) => Promise<void>;
  sendSms?: (to: string, text: string) => Promise<void>;
  now?: () => number;
}

type IdentityProvider = 'google' | 'kakao' | 'apple' | 'phone';
const APP_CALLBACK = 'aibiseo://login';
const OTP_TTL_MS = 5 * 60_000;
const LOGIN_TTL_MS = 10 * 60_000;
/** 문자 폭탄·요금 폭탄 방지 */
const OTP_LIMITS = { gapMs: 60_000, perNumberPerDay: 5, perIpPerHour: 10, totalPerDay: 100, attempts: 5 };

/** 한국 휴대폰 번호만 받는다: 010-1234-5678 / +82 10-1234-5678 → +821012345678 */
export function koreanMobile(raw: string): string | null {
  const d = raw.replace(/[\s().-]/g, '').replace(/^\+?82/, '0').replace(/^00/, '0');
  return /^01[016789]\d{7,8}$/.test(d) ? `+82${d.slice(1)}` : null;
}

let googleJwks: JWTVerifyGetKey | undefined;
const defaultGoogleKeys = (): JWTVerifyGetKey =>
  (googleJwks ??= createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs')));

let appleJwks: JWTVerifyGetKey | undefined;
const defaultAppleKeys = (): JWTVerifyGetKey => (appleJwks ??= createRemoteJWKSet(new URL('https://appleid.apple.com/auth/keys')));

let kakaoJwks: JWTVerifyGetKey | undefined;
const defaultKakaoKeys = (): JWTVerifyGetKey => (kakaoJwks ??= createRemoteJWKSet(new URL('https://kauth.kakao.com/.well-known/jwks.json')));
const USER_UNLINKED = 'https://schemas.openid.net/secevent/oauth/event-type/user-unlinked';

const hash = (token: string) => createHash('sha256').update(token).digest('hex');

export function localAuth(opts: LocalAuthOptions) {
  const ttl = opts.accessTtlSeconds ?? 3600;
  const limit = opts.signupsPerHourPerIp ?? 30;
  const key = new TextEncoder().encode(opts.jwtSecret);
  const signups = new Map<string, number[]>();

  const now = opts.now ?? Date.now;
  const otpByIp = new Map<string, number[]>();

  const fail = (c: Context, status: 400 | 401 | 422 | 429 | 502, code: string, msg: string) =>
    c.json({ code: status, error_code: code, msg }, status);

  async function issue(userId: string) {
    const now = Math.floor(Date.now() / 1000);
    const phone = (await opts.pg.query<{ p: string }>("select provider_user_id as p from auth.identities where user_id = $1 and provider = 'phone' limit 1", [userId])).rows[0]?.p ?? null;
    const u = (await opts.pg.query<{ email: string | null; is_anonymous: boolean }>('select email, is_anonymous from auth.users where id = $1', [userId])).rows[0];
    const anonymous = u?.is_anonymous ?? true;
    const access = await new SignJWT({ role: 'authenticated', is_anonymous: anonymous, aal: 'aal1', ...(u?.email ? { email: u.email } : {}) })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setSubject(userId)
      .setAudience('authenticated')
      .setIssuer(opts.issuer)
      .setIssuedAt(now)
      .setExpirationTime(now + ttl)
      .sign(key);
    const refresh = randomBytes(32).toString('base64url');
    await opts.pg.query('insert into auth.refresh_tokens (token_hash, user_id) values ($1, $2)', [hash(refresh), userId]);
    return {
      access_token: access,
      token_type: 'bearer',
      expires_in: ttl,
      expires_at: now + ttl,
      refresh_token: refresh,
      user: { id: userId, aud: 'authenticated', role: 'authenticated', is_anonymous: anonymous, email: u?.email ?? null, phone },
    };
  }

  const app = new Hono();

  // ── 카카오 로그인: 브라우저가 여는 주소라 apikey 헤더 없이 받는다. 대신 PKCE(challenge)와 1회용 state 로 지킨다. ──
  const backToApp = (c: Context, q: Record<string, string>) => {
    c.header('cache-control', 'no-store');
    return c.redirect(`${APP_CALLBACK}?${new URLSearchParams(q)}`, 302);
  };

  app.get('/kakao/start', async (c) => {
    if (!opts.kakao) return fail(c, 422, 'provider_disabled', '이 서버에서는 카카오 로그인이 꺼져 있어요');
    const challenge = c.req.query('challenge') ?? '';
    if (!/^[A-Za-z0-9_-]{43}$/.test(challenge)) return fail(c, 400, 'validation_failed', '로그인 요청이 올바르지 않아요');
    const state = randomBytes(24).toString('base64url');
    await opts.pg.query('delete from auth.login_attempts where expires_at < now()');
    await opts.pg.query("insert into auth.login_attempts (token_hash, kind, challenge, expires_at) values ($1, 'state', $2, $3)", [hash(state), challenge, new Date(now() + LOGIN_TTL_MS).toISOString()]);
    const u = new URL('https://kauth.kakao.com/oauth/authorize');
    u.search = new URLSearchParams({ client_id: opts.kakao.restKey, redirect_uri: opts.kakao.redirectUri, response_type: 'code', state }).toString();
    c.header('cache-control', 'no-store');
    return c.redirect(u.toString(), 302);
  });

  app.get('/kakao/callback', async (c) => {
    const k = opts.kakao;
    if (!k) return fail(c, 422, 'provider_disabled', '이 서버에서는 카카오 로그인이 꺼져 있어요');
    const row = (
      await opts.pg.query<{ challenge: string }>("delete from auth.login_attempts where token_hash = $1 and kind = 'state' and expires_at > now() returning challenge", [hash(c.req.query('state') ?? '')])
    ).rows[0];
    if (!row) return backToApp(c, { error: 'expired' });
    const code = c.req.query('code');
    if (!code) return backToApp(c, { error: 'cancelled' });
    const f = k.fetchImpl ?? fetch;
    try {
      const tr = await f('https://kauth.kakao.com/oauth/token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded;charset=utf-8' },
        body: new URLSearchParams({ grant_type: 'authorization_code', client_id: k.restKey, redirect_uri: k.redirectUri, code, ...(k.clientSecret ? { client_secret: k.clientSecret } : {}) }).toString(),
        signal: AbortSignal.timeout(15_000),
      });
      const token = ((await tr.json().catch(() => ({}))) as { access_token?: string }).access_token;
      if (!tr.ok || !token) return backToApp(c, { error: 'kakao' });
      const mr = await f('https://kapi.kakao.com/v2/user/me', { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000) });
      const me = (await mr.json().catch(() => ({}))) as { id?: number | string; properties?: { nickname?: string }; kakao_account?: { profile?: { nickname?: string } } };
      if (!mr.ok || !me.id) return backToApp(c, { error: 'kakao' });
      // 카카오 토큰은 사람을 확인하는 데만 쓰고 저장하지 않는다.
      const once = randomBytes(32).toString('base64url');
      await opts.pg.query("insert into auth.login_attempts (token_hash, kind, challenge, provider_user_id, name, expires_at) values ($1, 'code', $2, $3, $4, $5)", [
        hash(once), row.challenge, String(me.id), (me.kakao_account?.profile?.nickname ?? me.properties?.nickname ?? '').slice(0, 40) || null, new Date(now() + 2 * 60_000).toISOString(),
      ]);
      return backToApp(c, { code: once });
    } catch {
      return backToApp(c, { error: 'kakao' });
    }
  });

  /** 계정과 그 사람의 모든 데이터를 지운다(대화·연결·사용 기록 등은 auth.users 에 딸려 함께 지워진다). */
  async function deleteUser(userId: string): Promise<void> {
    await opts.beforeDelete?.(userId).catch((e) => console.warn('계정 삭제 전 정리 실패(삭제는 계속함)', e instanceof Error ? e.message : ''));
    await opts.pg.transaction(async (tx) => {
      await tx.query("delete from auth.phone_otps where phone in (select provider_user_id from auth.identities where user_id = $1 and provider = 'phone')", [userId]);
      await tx.query('delete from auth.users where id = $1', [userId]);
    });
  }

  // 카카오 쪽(카카오톡 설정의 '연결된 서비스' 등)에서 연결을 끊으면 카카오가 서명한 알림을 보낸다 → 우리 쪽 정보도 지운다.
  app.post('/kakao/webhook', async (c) => {
    const bad = (err: string, description: string) => c.json({ err, description }, 400);
    if (!opts.kakao) return bad('invalid_request', 'disabled');
    const raw = await c.req.text();
    if (!raw || raw.length > 10_000) return bad('invalid_request', 'empty or too large');
    let events: Record<string, { subject?: { sub?: unknown } }>;
    let sub: unknown;
    try {
      const { payload } = await jwtVerify(raw.trim(), opts.kakaoKeys ?? defaultKakaoKeys(), { issuer: 'https://kauth.kakao.com', audience: opts.kakao.restKey, algorithms: ['RS256'], typ: 'secevent+jwt' });
      events = (payload.events ?? {}) as typeof events;
      sub = events[USER_UNLINKED]?.subject?.sub ?? payload.sub;
    } catch (e) {
      const claim = (e as { claim?: string }).claim;
      return bad(claim === 'iss' ? 'invalid_issuer' : claim === 'aud' ? 'invalid_audience' : 'invalid_key', 'verification failed');
    }
    if (USER_UNLINKED in events && sub) {
      const gone = (await opts.pg.query<{ user_id: string }>("delete from auth.identities where provider = 'kakao' and provider_user_id = $1 returning user_id", [String(sub)])).rows[0];
      if (gone) {
        // 다른 로그인 수단(구글 등)도 연결된 계정이면 계정은 남긴다.
        const left = (await opts.pg.query<{ n: number }>('select count(*)::int as n from auth.identities where user_id = $1', [gone.user_id])).rows[0]?.n ?? 0;
        if (left === 0) await deleteUser(gone.user_id);
      }
    }
    return c.body(null, 202);
  });

  app.use('*', async (c, next) => {
    if (c.req.header('apikey') !== opts.publishableKey) return fail(c, 401, 'no_authorization', 'Invalid API key');
    await next();
  });

  app.post('/signup', async (c) => {
    const body = ((await c.req.json().catch(() => ({}))) ?? {}) as Record<string, unknown>;
    if (body.email || body.phone || body.password) {
      return fail(c, 422, 'email_provider_disabled', '로컬 서버는 익명 연결만 지원합니다');
    }
    const ip = opts.clientIp(c);
    const hourAgo = Date.now() - 3600_000;
    const recent = (signups.get(ip) ?? []).filter((t) => t > hourAgo);
    if (recent.length >= limit) return fail(c, 429, 'over_request_rate_limit', 'Request rate limit reached');
    signups.set(ip, [...recent, Date.now()]);

    const id = randomUUID();
    await opts.pg.query('insert into auth.users (id, is_anonymous) values ($1, true)', [id]);
    return c.json(await issue(id));
  });

  app.post('/token', async (c) => {
    if (c.req.query('grant_type') === 'id_token') return idTokenSignIn(c);
    if (c.req.query('grant_type') === 'login_code') return loginCode(c);
    if (c.req.query('grant_type') !== 'refresh_token') {
      return fail(c, 400, 'validation_failed', '지원하지 않는 grant_type 입니다');
    }
    const body = ((await c.req.json().catch(() => ({}))) ?? {}) as Record<string, unknown>;
    const token = typeof body.refresh_token === 'string' ? body.refresh_token : '';
    if (!token) return fail(c, 400, 'refresh_token_not_found', 'Invalid Refresh Token: Refresh Token Not Found');
    // 한 번 쓴 갱신 토큰은 즉시 폐기(교체)한다.
    const rows = (
      await opts.pg.query<{ user_id: string }>(
        'update auth.refresh_tokens set revoked = true where token_hash = $1 and not revoked returning user_id',
        [hash(token)],
      )
    ).rows;
    const userId = rows[0]?.user_id;
    if (!userId) return fail(c, 400, 'refresh_token_not_found', 'Invalid Refresh Token: Refresh Token Not Found');
    return c.json(await issue(userId));
  });

  /** 회원 탈퇴: 로그인한 본인만. 되돌릴 수 없다. */
  app.delete('/user', async (c) => {
    let userId: string | undefined;
    try {
      userId = (await jwtVerify(c.req.header('authorization')?.replace(/^Bearer\s+/i, '') ?? '', key, { issuer: opts.issuer, audience: 'authenticated' })).payload.sub;
    } catch {
      /* 아래에서 거절 */
    }
    if (!userId) return fail(c, 401, 'no_authorization', '다시 로그인한 뒤 해 주세요');
    await deleteUser(userId);
    return c.json({ deleted: true });
  });

  // ── 휴대폰 번호 로그인 ──
  const otpHash = (phone: string, code: string) => createHmac('sha256', opts.jwtSecret).update(`otp:${phone}:${code}`).digest('hex');

  app.post('/otp', async (c) => {
    if (!opts.sendSms) return fail(c, 422, 'phone_provider_disabled', '이 서버에서는 휴대폰 번호 로그인이 꺼져 있어요');
    const body = ((await c.req.json().catch(() => ({}))) ?? {}) as Record<string, unknown>;
    const phone = koreanMobile(typeof body.phone === 'string' ? body.phone.slice(0, 30) : '');
    if (!phone) return fail(c, 400, 'validation_failed', '휴대폰 번호를 확인해 주세요 (예: 010-1234-5678)');
    const t = now();
    const ip = opts.clientIp(c);
    const recent = (otpByIp.get(ip) ?? []).filter((x) => x > t - 3600_000);
    if (recent.length >= OTP_LIMITS.perIpPerHour) return fail(c, 429, 'over_sms_send_rate_limit', '인증번호를 너무 많이 요청했어요. 한 시간 뒤에 다시 해 주세요.');
    const day = new Date(t + 9 * 3600_000).toISOString().slice(0, 10);
    const total = (await opts.pg.query<{ n: number }>('select coalesce(sum(day_count), 0)::int as n from auth.phone_otps where day = $1', [day])).rows[0]?.n ?? 0;
    if (total >= OTP_LIMITS.totalPerDay) return fail(c, 429, 'over_sms_send_rate_limit', '오늘 보낼 수 있는 인증 문자를 다 썼어요. 내일 다시 해 주세요.');
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    // 조건(1분 간격, 하루 5번)을 만족할 때만 한 번에 바꾼다. 동시에 여러 번 눌러도 한 통만 나간다.
    const ok = (
      await opts.pg.query<{ phone: string }>(
        `insert into auth.phone_otps as o (phone, code_hash, attempts, expires_at, sent_at, day, day_count) values ($1, $2, 0, $3, $4, $5, 1)
         on conflict (phone) do update set code_hash = excluded.code_hash, attempts = 0, expires_at = excluded.expires_at, sent_at = excluded.sent_at, day = excluded.day,
           day_count = case when o.day = excluded.day then o.day_count + 1 else 1 end
         where o.sent_at <= $6 and (o.day <> excluded.day or o.day_count < $7)
         returning phone`,
        [phone, otpHash(phone, code), new Date(t + OTP_TTL_MS).toISOString(), new Date(t).toISOString(), day, new Date(t - OTP_LIMITS.gapMs).toISOString(), OTP_LIMITS.perNumberPerDay],
      )
    ).rows[0];
    if (!ok) return fail(c, 429, 'over_sms_send_rate_limit', '인증번호는 1분에 한 번, 하루 5번까지 받을 수 있어요.');
    otpByIp.set(ip, [...recent, t]);
    try {
      await opts.sendSms(phone, `[파우치] 인증번호 ${code} (5분 안에 입력). 다른 사람에게 알려 주지 마세요.`);
    } catch (e) {
      console.error('인증 문자 실패', e instanceof Error ? e.message : '');
      return fail(c, 502, 'sms_send_failed', '인증 문자를 보내지 못했어요. 잠시 후 다시 해 주세요.');
    }
    return c.json({});
  });

  app.post('/verify', async (c) => {
    if (!opts.sendSms) return fail(c, 422, 'phone_provider_disabled', '이 서버에서는 휴대폰 번호 로그인이 꺼져 있어요');
    const body = ((await c.req.json().catch(() => ({}))) ?? {}) as Record<string, unknown>;
    const phone = koreanMobile(typeof body.phone === 'string' ? body.phone.slice(0, 30) : '');
    const code = typeof body.token === 'string' ? body.token.trim() : '';
    if (body.type !== 'sms' || !phone || !/^\d{6}$/.test(code)) return fail(c, 400, 'validation_failed', '인증번호 6자리를 입력해 주세요');
    // 시도 횟수를 먼저 올리고 비교한다(동시에 여러 번 넣어도 5번을 넘지 못한다).
    const row = (
      await opts.pg.query<{ code_hash: string }>('update auth.phone_otps set attempts = attempts + 1 where phone = $1 and attempts < $2 and expires_at > $3 returning code_hash', [phone, OTP_LIMITS.attempts, new Date(now()).toISOString()])
    ).rows[0];
    if (!row) return fail(c, 400, 'otp_expired', '인증번호가 만료됐거나 너무 많이 틀렸어요. 새로 받아 주세요.');
    if (!timingSafeEqual(Buffer.from(row.code_hash, 'hex'), Buffer.from(otpHash(phone, code), 'hex'))) return fail(c, 400, 'otp_expired', '인증번호가 맞지 않아요.');
    // 한 번 쓴 인증번호는 바로 못 쓰게 한다(보낸 횟수 기록은 남긴다). 동시에 두 번 넣으면 한쪽만 성공한다.
    const used = (await opts.pg.query<{ phone: string }>("update auth.phone_otps set expires_at = 'epoch' where phone = $1 and code_hash = $2 and expires_at > $3 returning phone", [phone, row.code_hash, new Date(now()).toISOString()])).rows[0];
    if (!used) return fail(c, 400, 'otp_expired', '인증번호가 이미 쓰였어요. 새로 받아 주세요.');
    return c.json(await issue(await signIn(c, 'phone', phone, null, null)));
  });

  /** 카카오 로그인 마무리: 앱이 받은 1회용 코드 + 처음에 만든 verifier */
  async function loginCode(c: Context) {
    const body = ((await c.req.json().catch(() => ({}))) ?? {}) as Record<string, unknown>;
    const code = typeof body.code === 'string' ? body.code : '';
    const verifier = typeof body.verifier === 'string' ? body.verifier : '';
    const row = code
      ? (await opts.pg.query<{ challenge: string; provider_user_id: string; name: string | null }>("delete from auth.login_attempts where token_hash = $1 and kind = 'code' and expires_at > now() returning challenge, provider_user_id, name", [hash(code)])).rows[0]
      : undefined;
    if (!row || !verifier || createHash('sha256').update(verifier).digest('base64url') !== row.challenge) {
      return fail(c, 400, 'bad_code', '카카오 로그인을 확인하지 못했어요. 다시 시도해 주세요.');
    }
    return c.json(await issue(await signIn(c, 'kakao', row.provider_user_id, null, row.name)));
  }

  /** 구글·애플 id_token 으로 로그인(없으면 가입). */
  async function idTokenSignIn(c: Context) {
    const body = ((await c.req.json().catch(() => ({}))) ?? {}) as Record<string, unknown>;
    const apple = body.provider === 'apple';
    const label = apple ? '애플' : '구글';
    const allowed = ((apple ? opts.appleClientIds : opts.googleClientIds) ?? []).filter(Boolean);
    if (!allowed.length) return fail(c, 422, 'provider_disabled', `이 서버에서는 ${label} 로그인이 꺼져 있어요`);
    if ((body.provider !== 'google' && !apple) || typeof body.id_token !== 'string' || body.id_token.length > 8000) {
      return fail(c, 400, 'validation_failed', '로그인 정보가 올바르지 않아요');
    }
    let claims: Record<string, unknown>;
    try {
      const v = await jwtVerify(body.id_token, apple ? (opts.appleKeys ?? defaultAppleKeys()) : (opts.googleKeys ?? defaultGoogleKeys()), {
        issuer: apple ? 'https://appleid.apple.com' : ['https://accounts.google.com', 'accounts.google.com'],
        audience: allowed,
        clockTolerance: 30,
      });
      claims = v.payload as Record<string, unknown>;
    } catch {
      return fail(c, 400, 'bad_jwt', `${label} 로그인을 확인하지 못했어요. 다시 시도해 주세요.`);
    }
    // nonce: 앱이 만든 원문을 받아 SHA-256 이 토큰 안의 nonce 와 같은지 본다(Supabase 와 같은 방식). 재사용 공격 방지.
    const raw = typeof body.nonce === 'string' ? body.nonce : '';
    if (typeof claims.nonce !== 'string' || !raw || hash(raw) !== claims.nonce) {
      return fail(c, 400, 'bad_jwt', `${label} 로그인 확인값(nonce)이 맞지 않아요. 다시 시도해 주세요.`);
    }
    const verified = claims.email_verified === true || claims.email_verified === 'true';
    if (!apple && !verified) return fail(c, 400, 'email_not_confirmed', '구글 계정 이메일 확인이 안 됐어요.');
    const sub = String(claims.sub ?? '');
    const email = verified && typeof claims.email === 'string' ? claims.email.toLowerCase() : null;
    if (!sub) return fail(c, 400, 'bad_jwt', `${label} 계정 정보가 없어요.`);
    const name = typeof claims.name === 'string' ? claims.name.slice(0, 40) : null;
    return c.json(await issue(await signIn(c, apple ? 'apple' : 'google', sub, email, name)));
  }

  /** 확인이 끝난 외부 계정 → 우리 사용자. 처음이면 만들고, 익명으로 쓰던 계정이 있으면 거기에 연결한다. */
  async function signIn(c: Context, provider: IdentityProvider, sub: string, email: string | null, name: string | null): Promise<string> {
    // 지금 익명으로 쓰던 계정이 있으면(Authorization) 그 계정에 연결해 대화·프로젝트를 이어 쓴다.
    let currentAnon: string | null = null;
    const bearer = c.req.header('authorization')?.replace(/^Bearer\s+/i, '') ?? '';
    if (bearer) {
      try {
        const { payload } = await jwtVerify(bearer, key, { issuer: opts.issuer, audience: 'authenticated' });
        if (payload.is_anonymous === true && payload.sub) currentAnon = payload.sub;
      } catch {
        /* 만료·잘못된 토큰이면 연결하지 않고 일반 로그인 */
      }
    }
    const userId = await opts.pg.transaction(async (tx) => {
      const found = (await tx.query<{ user_id: string }>('select user_id from auth.identities where provider = $1 and provider_user_id = $2', [provider, sub])).rows[0];
      if (found) {
        await tx.query('update auth.identities set last_sign_in_at = now(), email = coalesce($3, email) where provider = $1 and provider_user_id = $2', [provider, sub, email]);
        return found.user_id;
      }
      let id = currentAnon;
      if (id) {
        const linked = (await tx.query<{ n: number }>('select count(*)::int as n from auth.identities where user_id = $1', [id])).rows[0]?.n ?? 0;
        if (linked > 0) id = null;
      }
      if (id) {
        await tx.query('update auth.users set is_anonymous = false, email = $2 where id = $1', [id, email]);
      } else {
        id = randomUUID();
        await tx.query('insert into auth.users (id, is_anonymous, email) values ($1, false, $2)', [id, email]);
      }
      await tx.query('insert into auth.identities (provider, provider_user_id, user_id, email) values ($1, $2, $3, $4)', [provider, sub, id, email]);
      return id;
    });
    if (name) {
      await opts.pg.query('insert into public.profiles (id, display_name) values ($1, $2) on conflict (id) do update set display_name = coalesce(public.profiles.display_name, excluded.display_name)', [userId, name]).catch(() => {});
    }
    return userId;
  }

  return app;
}
