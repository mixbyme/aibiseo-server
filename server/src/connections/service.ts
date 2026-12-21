import { createHash, randomBytes } from 'node:crypto';
import type { Db } from '../db.js';
import type { KeyBox } from './keybox.js';

export type ConnectProvider = 'openrouter';

export interface AiConnection {
  provider: string;
  keyHint: string;
  connectedAt: string;
}

export class ConnectError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: 400 | 403 | 404 | 409 | 429 | 502 | 503 = 400,
  ) {
    super(message);
  }
}

const SESSION_TTL_MS = 10 * 60 * 1000;
const MAX_SESSIONS_PER_10MIN = 5;
const OPENROUTER_AUTH = 'https://openrouter.ai/auth';
const OPENROUTER_EXCHANGE = 'https://openrouter.ai/api/v1/auth/keys';

export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(48).toString('base64url'); // 64자
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

/**
 * 사용자 본인의 AI 계정 연결.
 * OpenRouter: PKCE 로 한 번 로그인 → 사용자 전용 키를 받아 암호화 저장 → 그 사용자 요청은 그 키(본인 크레딧)로 처리.
 */
export class AiConnections {
  constructor(
    private readonly o: {
      db: Db;
      box: KeyBox;
      /** 콜백을 받을 공개 https 주소 (예: https://….trycloudflare.com). 없으면 연결 기능을 끈다. */
      publicBaseUrl?: string;
      fetchImpl?: typeof fetch;
      now?: () => Date;
    },
  ) {}

  get available(): boolean {
    return Boolean(this.o.publicBaseUrl && /^https:\/\//.test(this.o.publicBaseUrl));
  }

  callbackUrl(): string {
    return `${this.o.publicBaseUrl!.replace(/\/$/, '')}/oauth/openrouter/callback`;
  }

  private now() {
    return this.o.now?.() ?? new Date();
  }

  async startOpenRouter(userId: string): Promise<{ url: string }> {
    if (!this.available) throw new ConnectError('connect_unavailable', '서버에 공개 https 주소(PUBLIC_BASE_URL)가 없어 계정 연결을 할 수 없어요.', 503);
    const { verifier, challenge } = pkcePair();
    const state = randomBytes(32).toString('base64url');
    const since = new Date(this.now().getTime() - SESSION_TTL_MS).toISOString();

    await this.o.db.asService(async (q) => {
      await q('delete from public.ai_connect_sessions where created_at < $1', [since]);
      const n =
        (
          await q<{ n: number }>('select count(*)::int as n from public.ai_connect_sessions where user_id = $1 and created_at >= $2', [
            userId,
            since,
          ])
        )[0]?.n ?? 0;
      if (n >= MAX_SESSIONS_PER_10MIN) throw new ConnectError('too_many', '연결 시도가 너무 많아요. 10분 뒤에 다시 해 주세요.', 429);
      await q('insert into public.ai_connect_sessions (state, user_id, provider, code_verifier, created_at) values ($1, $2, $3, $4, $5)', [
        state,
        userId,
        'openrouter',
        verifier,
        this.now().toISOString(),
      ]);
    });

    const url = new URL(OPENROUTER_AUTH);
    url.searchParams.set('callback_url', this.callbackUrl());
    url.searchParams.set('code_challenge', challenge);
    url.searchParams.set('code_challenge_method', 'S256');
    url.searchParams.set('state', state);
    url.searchParams.set('key_label', 'AI 비서 앱');
    return { url: url.toString() };
  }

  /** OpenRouter 가 돌려보낸 code·state 로 키를 받아 저장한다. 성공하면 사용자 id. */
  async finishOpenRouter(state: string, code: string): Promise<string> {
    if (!/^[A-Za-z0-9_-]{32,128}$/.test(state) || !code || code.length > 2000) {
      throw new ConnectError('bad_request', '연결 정보가 올바르지 않아요. 앱에서 다시 시도해 주세요.');
    }
    // 1회용: 먼저 사용 표시를 해서 같은 code 로 두 번 교환하지 못하게 한다.
    const session = await this.o.db.asService(async (q) => {
      const rows = await q<{ user_id: string; code_verifier: string; created_at: string | Date }>(
        `update public.ai_connect_sessions set used_at = $2
          where state = $1 and used_at is null and provider = 'openrouter'
          returning user_id, code_verifier, created_at`,
        [state, this.now().toISOString()],
      );
      return rows[0];
    });
    if (!session) throw new ConnectError('expired', '연결 요청이 만료됐거나 이미 사용됐어요. 앱에서 다시 시도해 주세요.', 404);
    if (this.now().getTime() - new Date(session.created_at).getTime() > SESSION_TTL_MS) {
      throw new ConnectError('expired', '연결 요청이 만료됐어요(10분). 앱에서 다시 시도해 주세요.', 404);
    }

    const res = await (this.o.fetchImpl ?? fetch)(OPENROUTER_EXCHANGE, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, code_verifier: session.code_verifier, code_challenge_method: 'S256' }),
    }).catch(() => null);
    if (!res || !res.ok) {
      throw new ConnectError('exchange_failed', 'OpenRouter 에서 키를 받지 못했어요. 앱에서 다시 시도해 주세요.', 502);
    }
    const body = (await res.json().catch(() => null)) as { key?: unknown; user_id?: unknown } | null;
    const key = typeof body?.key === 'string' ? body.key : '';
    if (!/^sk-or-[A-Za-z0-9_-]{10,}$/.test(key)) throw new ConnectError('exchange_failed', 'OpenRouter 가 올바른 키를 주지 않았어요.', 502);

    await this.save(session.user_id, 'openrouter', key, typeof body?.user_id === 'string' ? body.user_id : null);
    return session.user_id;
  }

  private async save(userId: string, provider: string, key: string, externalUserId: string | null) {
    const sealed = this.o.box.seal(key, `${userId}:${provider}`);
    await this.o.db.asService((q) =>
      q(
        `insert into public.user_ai_keys (user_id, provider, key_ciphertext, key_hint, external_user_id)
              values ($1, $2, $3, $4, $5)
         on conflict (user_id, provider) do update
              set key_ciphertext = excluded.key_ciphertext, key_hint = excluded.key_hint,
                  external_user_id = excluded.external_user_id, updated_at = now()`,
        [userId, provider, sealed, `…${key.slice(-4)}`, externalUserId],
      ),
    );
  }

  /** 앱에 보여 줄 연결 목록. 키 본문은 절대 포함하지 않는다(RLS + 열 권한으로도 막힘). */
  async list(userId: string): Promise<AiConnection[]> {
    const rows = await this.o.db.asUser(userId, (q) =>
      q<{ provider: string; key_hint: string; created_at: string | Date }>(
        'select provider, key_hint, created_at from public.user_ai_keys order by created_at',
      ),
    );
    return rows.map((r) => ({ provider: r.provider, keyHint: r.key_hint, connectedAt: new Date(r.created_at).toISOString() }));
  }

  async disconnect(userId: string, provider: string): Promise<boolean> {
    const rows = await this.o.db.asService((q) =>
      q('delete from public.user_ai_keys where user_id = $1 and provider = $2 returning provider', [userId, provider]),
    );
    return rows.length > 0;
  }

  /** 서버 내부 전용: 그 사용자의 키를 복호화해 돌려준다. 없으면 null. */
  async keyFor(userId: string, provider: string): Promise<string | null> {
    const rows = await this.o.db.asService((q) =>
      q<{ key_ciphertext: string }>('select key_ciphertext from public.user_ai_keys where user_id = $1 and provider = $2', [userId, provider]),
    );
    if (!rows[0]) return null;
    return this.o.box.open(rows[0].key_ciphertext, `${userId}:${provider}`);
  }
}
