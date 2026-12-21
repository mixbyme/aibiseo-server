import { createHash, randomBytes, randomInt } from 'node:crypto';
import type { Db } from '../db.js';

/**
 * 사용자의 Claude·ChatGPT 앱이 "AI 팀" 커넥터를 붙일 때 쓰는 OAuth 2.1(PKCE) 서버.
 *
 * 흐름: Claude 앱이 스스로 클라이언트 등록 → 로그인 창(우리 서버 페이지)에서 사용자가
 * 우리 iPhone 앱(구글 로그인)에 뜬 "연결 코드"를 입력 → 같은 계정으로 묶인 토큰 발급.
 * 비밀번호·AI 키는 오가지 않는다. 토큰·코드는 해시로만 저장한다.
 */

export const ACCESS_TTL_S = 3600;
const REFRESH_TTL_S = 30 * 24 * 3600;
const PAIR_TTL_S = 600;
const CODE_TTL_S = 300;
/** 헷갈리는 글자(0/O, 1/I/L)를 뺀 32글자 */
const PAIR_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

export const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const token = () => randomBytes(32).toString('base64url');
const b64urlSha = (s: string) => createHash('sha256').update(s).digest('base64url');

export class McpAuthError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

export interface McpCaller {
  userId: string;
  clientName: string;
}

/** 등록한 앱 이름으로 어느 AI 인지 본다(채널에 "Claude"·"ChatGPT" 로 표시). */
export function appLabel(clientName: string): { name: string; role: 'developer' | 'reviewer' | 'designer' | null } {
  if (/claude|anthropic/i.test(clientName)) return { name: 'Claude', role: 'developer' };
  if (/chatgpt|openai|gpt/i.test(clientName)) return { name: 'ChatGPT', role: 'reviewer' };
  if (/gemini|google/i.test(clientName)) return { name: 'Gemini', role: 'designer' };
  return { name: (clientName.trim() || '외부 AI').slice(0, 20), role: null };
}

function okRedirect(u: string): boolean {
  try {
    const url = new URL(u);
    // https 만. 개발용 로컬 주소(http://localhost·127.0.0.1)는 허용(MCP 검사 도구용).
    return url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname));
  } catch {
    return false;
  }
}

export class McpAuth {
  constructor(
    private readonly db: Db,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private at(seconds: number) {
    return new Date(this.now().getTime() + seconds * 1000).toISOString();
  }

  /** RFC 7591 동적 클라이언트 등록(비밀값 없는 공개 클라이언트만). */
  async register(body: unknown) {
    const b = (body ?? {}) as { client_name?: unknown; redirect_uris?: unknown };
    const uris = Array.isArray(b.redirect_uris) ? b.redirect_uris.filter((u): u is string => typeof u === 'string') : [];
    if (!uris.length || uris.length > 10 || !uris.every(okRedirect)) {
      throw new McpAuthError('invalid_redirect_uri', 'redirect_uris 는 https 주소여야 합니다');
    }
    const name = typeof b.client_name === 'string' ? b.client_name.slice(0, 100) : '';
    const clientId = `mcp_${randomBytes(16).toString('hex')}`;
    await this.db.asService((q) =>
      q('insert into public.mcp_clients (client_id, client_name, redirect_uris) values ($1, $2, $3)', [clientId, name, JSON.stringify(uris)]),
    );
    return {
      client_id: clientId,
      client_name: name,
      redirect_uris: uris,
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    };
  }

  async client(clientId: string): Promise<{ clientId: string; clientName: string; redirectUris: string[] } | null> {
    if (!/^mcp_[0-9a-f]{32}$/.test(clientId)) return null;
    const rows = await this.db.asService((q) =>
      q<{ client_name: string; redirect_uris: string[] | string }>('select client_name, redirect_uris from public.mcp_clients where client_id = $1', [clientId]),
    );
    const r = rows[0];
    if (!r) return null;
    const uris = typeof r.redirect_uris === 'string' ? (JSON.parse(r.redirect_uris) as string[]) : r.redirect_uris;
    return { clientId, clientName: r.client_name, redirectUris: uris };
  }

  /** 우리 앱(로그인한 사용자)이 받는 연결 코드. 예: K7P2-9QXM. 이전 코드는 무효로 한다. */
  async createPairCode(userId: string): Promise<{ code: string; expiresIn: number }> {
    const raw = Array.from({ length: 8 }, () => PAIR_ALPHABET[randomInt(PAIR_ALPHABET.length)]).join('');
    await this.db.asService(async (q) => {
      await q('delete from public.mcp_pair_codes where user_id = $1 and used_at is null', [userId]);
      await q('insert into public.mcp_pair_codes (code_hash, user_id, expires_at) values ($1, $2, $3)', [sha(raw), userId, this.at(PAIR_TTL_S)]);
    });
    return { code: `${raw.slice(0, 4)}-${raw.slice(4)}`, expiresIn: PAIR_TTL_S };
  }

  static normalizePair(input: string) {
    return input.toUpperCase().replace(/[^A-Z0-9]/g, '');
  }

  /** 로그인 창에서 연결 코드 확인 → 인가 코드. */
  async authorize(p: { clientId: string; redirectUri: string; codeChallenge: string; pairCode: string }): Promise<string> {
    const client = await this.client(p.clientId);
    if (!client || !client.redirectUris.includes(p.redirectUri)) throw new McpAuthError('invalid_client', '알 수 없는 앱이에요. 커넥터를 다시 추가해 주세요.');
    if (!/^[A-Za-z0-9_-]{43,128}$/.test(p.codeChallenge)) throw new McpAuthError('invalid_request', 'PKCE 값이 올바르지 않아요');
    const pair = McpAuth.normalizePair(p.pairCode);
    if (pair.length !== 8) throw new McpAuthError('bad_code', '연결 코드 8자리를 확인해 주세요.');
    const code = token();
    await this.db.asService(async (q) => {
      const rows = await q<{ user_id: string }>(
        'update public.mcp_pair_codes set used_at = now() where code_hash = $1 and used_at is null and expires_at > $2 returning user_id',
        [sha(pair), this.now().toISOString()],
      );
      const userId = rows[0]?.user_id;
      if (!userId) throw new McpAuthError('bad_code', '연결 코드가 맞지 않거나 시간이 지났어요. 앱에서 새 코드를 받아 주세요.');
      await q(
        'insert into public.mcp_auth_codes (code_hash, client_id, user_id, redirect_uri, code_challenge, expires_at) values ($1, $2, $3, $4, $5, $6)',
        [sha(code), p.clientId, userId, p.redirectUri, p.codeChallenge, this.at(CODE_TTL_S)],
      );
    });
    return code;
  }

  private async issue(q: Parameters<Parameters<Db['asService']>[0]>[0], clientId: string, userId: string) {
    const access = token();
    const refresh = token();
    await q('insert into public.mcp_tokens (token_hash, kind, client_id, user_id, expires_at) values ($1, $2, $3, $4, $5), ($6, $7, $3, $4, $8)', [
      sha(access), 'access', clientId, userId, this.at(ACCESS_TTL_S), sha(refresh), 'refresh', this.at(REFRESH_TTL_S),
    ]);
    return { access_token: access, token_type: 'Bearer', expires_in: ACCESS_TTL_S, refresh_token: refresh, scope: 'ai-team' };
  }

  /** /token: authorization_code(PKCE) 또는 refresh_token(교체). */
  async token(params: Record<string, string | undefined>) {
    const clientId = params.client_id ?? '';
    if (params.grant_type === 'authorization_code') {
      const code = params.code ?? '';
      const verifier = params.code_verifier ?? '';
      // 코드는 먼저 "사용됨"으로 확정한다(실패한 시도로도 소모 → 다시 쓸 수 없음).
      const rows = await this.db.asService((q) =>
        q<{ client_id: string; user_id: string; redirect_uri: string; code_challenge: string }>(
          'update public.mcp_auth_codes set used_at = now() where code_hash = $1 and used_at is null and expires_at > $2 returning client_id, user_id, redirect_uri, code_challenge',
          [sha(code), this.now().toISOString()],
        ),
      );
      const r = rows[0];
      if (!r) throw new McpAuthError('invalid_grant', '인가 코드가 없거나 만료됐어요');
      if (clientId && clientId !== r.client_id) throw new McpAuthError('invalid_grant', '다른 앱의 코드예요');
      if (params.redirect_uri && params.redirect_uri !== r.redirect_uri) throw new McpAuthError('invalid_grant', 'redirect_uri 가 달라요');
      if (!verifier || b64urlSha(verifier) !== r.code_challenge) throw new McpAuthError('invalid_grant', 'PKCE 확인 실패');
      return this.db.asService((q) => this.issue(q, r.client_id, r.user_id));
    }
    if (params.grant_type === 'refresh_token') {
      const rt = params.refresh_token ?? '';
      return this.db.asService(async (q) => {
        const rows = await q<{ client_id: string; user_id: string }>(
          "update public.mcp_tokens set revoked = true where token_hash = $1 and kind = 'refresh' and not revoked and expires_at > $2 returning client_id, user_id",
          [sha(rt), this.now().toISOString()],
        );
        const r = rows[0];
        if (!r || (clientId && clientId !== r.client_id)) throw new McpAuthError('invalid_grant', '갱신 토큰이 없거나 만료됐어요');
        return this.issue(q, r.client_id, r.user_id);
      });
    }
    throw new McpAuthError('unsupported_grant_type', '지원하지 않는 grant_type');
  }

  async verify(accessToken: string): Promise<McpCaller | null> {
    if (!accessToken || accessToken.length > 200) return null;
    const rows = await this.db.asService((q) =>
      q<{ user_id: string; client_name: string }>(
        `select t.user_id, c.client_name from public.mcp_tokens t join public.mcp_clients c on c.client_id = t.client_id
         where t.token_hash = $1 and t.kind = 'access' and not t.revoked and t.expires_at > $2`,
        [sha(accessToken), this.now().toISOString()],
      ),
    );
    const r = rows[0];
    return r ? { userId: r.user_id, clientName: r.client_name } : null;
  }

  /** 우리 앱에서 "연결 끊기": 이 사용자의 커넥터 토큰을 모두 무효로. */
  async revokeAll(userId: string) {
    await this.db.asService((q) => q('update public.mcp_tokens set revoked = true where user_id = $1 and not revoked', [userId]));
  }

  async connectedApps(userId: string): Promise<string[]> {
    const rows = await this.db.asService((q) =>
      q<{ client_name: string }>(
        `select distinct c.client_name from public.mcp_tokens t join public.mcp_clients c on c.client_id = t.client_id
         where t.user_id = $1 and t.kind = 'refresh' and not t.revoked and t.expires_at > $2`,
        [userId, this.now().toISOString()],
      ),
    );
    return [...new Set(rows.map((r) => appLabel(r.client_name).name))];
  }
}
