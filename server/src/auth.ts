import { createRemoteJWKSet, decodeProtectedHeader, jwtVerify, type JWTVerifyGetKey } from 'jose';

export type Verifier = (token: string) => Promise<{ userId: string }>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class AuthError extends Error {}

/**
 * Supabase Auth 가 발급한 access token 을 검증한다.
 * 비대칭 서명 키(JWKS)를 기본으로 쓰고, 예전 방식(HS256 공유 비밀)도 secret 이 주어지면 받는다.
 */
export function jwtVerifier(opts: { issuer: string; keys: JWTVerifyGetKey; hsSecret?: string }): Verifier {
  const secret = opts.hsSecret ? new TextEncoder().encode(opts.hsSecret) : undefined;
  const common = { issuer: opts.issuer, audience: 'authenticated' };

  return async (token) => {
    let payload;
    try {
      const { alg } = decodeProtectedHeader(token);
      payload =
        alg === 'HS256'
          ? secret
            ? (await jwtVerify(token, secret, { ...common, algorithms: ['HS256'] })).payload
            : (() => {
                throw new AuthError('HS256 토큰을 받을 설정이 없습니다');
              })()
          : (await jwtVerify(token, opts.keys, { ...common, algorithms: ['ES256', 'RS256', 'EdDSA'] })).payload;
    } catch (e) {
      throw e instanceof AuthError ? e : new AuthError('유효하지 않은 토큰');
    }
    if (typeof payload.sub !== 'string' || !UUID.test(payload.sub)) throw new AuthError('토큰에 사용자 정보가 없습니다');
    if (payload.role !== 'authenticated') throw new AuthError('로그인한 사용자 토큰이 아닙니다');
    return { userId: payload.sub };
  };
}

export function supabaseVerifier(supabaseUrl: string, hsSecret?: string): Verifier {
  const issuer = `${supabaseUrl.replace(/\/$/, '')}/auth/v1`;
  const keys = createRemoteJWKSet(new URL(`${issuer}/.well-known/jwks.json`));
  return jwtVerifier({ issuer, keys, hsSecret });
}
