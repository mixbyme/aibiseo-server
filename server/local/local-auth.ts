import { createHash, randomBytes, randomUUID } from 'node:crypto';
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
}

let googleJwks: JWTVerifyGetKey | undefined;
const defaultGoogleKeys = (): JWTVerifyGetKey =>
  (googleJwks ??= createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs')));

const hash = (token: string) => createHash('sha256').update(token).digest('hex');

export function localAuth(opts: LocalAuthOptions) {
  const ttl = opts.accessTtlSeconds ?? 3600;
  const limit = opts.signupsPerHourPerIp ?? 30;
  const key = new TextEncoder().encode(opts.jwtSecret);
  const signups = new Map<string, number[]>();

  const fail = (c: Context, status: 400 | 401 | 422 | 429, code: string, msg: string) =>
    c.json({ code: status, error_code: code, msg }, status);

  async function issue(userId: string) {
    const now = Math.floor(Date.now() / 1000);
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
      user: { id: userId, aud: 'authenticated', role: 'authenticated', is_anonymous: anonymous, email: u?.email ?? null },
    };
  }

  const app = new Hono();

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
    if (c.req.query('grant_type') === 'id_token') return googleSignIn(c);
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

  /** 구글 id_token 으로 로그인(없으면 가입). */
  async function googleSignIn(c: Context) {
    const allowed = (opts.googleClientIds ?? []).filter(Boolean);
    if (!allowed.length) return fail(c, 422, 'provider_disabled', '이 서버에서는 구글 로그인이 꺼져 있어요');
    const body = ((await c.req.json().catch(() => ({}))) ?? {}) as Record<string, unknown>;
    if (body.provider !== 'google' || typeof body.id_token !== 'string' || body.id_token.length > 8000) {
      return fail(c, 400, 'validation_failed', '구글 로그인 정보가 올바르지 않아요');
    }
    let claims: Record<string, unknown>;
    try {
      const v = await jwtVerify(body.id_token, opts.googleKeys ?? defaultGoogleKeys(), {
        issuer: ['https://accounts.google.com', 'accounts.google.com'],
        audience: allowed,
        clockTolerance: 30,
      });
      claims = v.payload as Record<string, unknown>;
    } catch {
      return fail(c, 400, 'bad_jwt', '구글 로그인을 확인하지 못했어요. 다시 시도해 주세요.');
    }
    // nonce: 앱이 만든 원문을 받아 SHA-256 이 토큰 안의 nonce 와 같은지 본다(Supabase 와 같은 방식). 재사용 공격 방지.
    const raw = typeof body.nonce === 'string' ? body.nonce : '';
    if (typeof claims.nonce !== 'string' || !raw || hash(raw) !== claims.nonce) {
      return fail(c, 400, 'bad_jwt', '구글 로그인 확인값(nonce)이 맞지 않아요. 다시 시도해 주세요.');
    }
    if (claims.email_verified !== true && claims.email_verified !== 'true') {
      return fail(c, 400, 'email_not_confirmed', '구글 계정 이메일 확인이 안 됐어요.');
    }
    const sub = String(claims.sub ?? '');
    const email = typeof claims.email === 'string' ? claims.email.toLowerCase() : null;
    if (!sub) return fail(c, 400, 'bad_jwt', '구글 계정 정보가 없어요.');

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
      const found = (await tx.query<{ user_id: string }>("select user_id from auth.identities where provider = 'google' and provider_user_id = $1", [sub])).rows[0];
      if (found) {
        await tx.query("update auth.identities set last_sign_in_at = now(), email = $2 where provider = 'google' and provider_user_id = $1", [sub, email]);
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
      await tx.query("insert into auth.identities (provider, provider_user_id, user_id, email) values ('google', $1, $2, $3)", [sub, id, email]);
      return id;
    });
    const name = typeof claims.name === 'string' ? claims.name.slice(0, 40) : null;
    if (name) {
      await opts.pg.query('insert into public.profiles (id, display_name) values ($1, $2) on conflict (id) do update set display_name = coalesce(public.profiles.display_name, excluded.display_name)', [userId, name]).catch(() => {});
    }
    return c.json(await issue(userId));
  }

  return app;
}
