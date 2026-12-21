import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { createApp } from '../src/app.js';
import { jwtVerifier } from '../src/auth.js';
import { PriceBook } from '../src/ai/pricing.js';
import { AiRouter, defaultRoutes } from '../src/ai/router.js';
import { latest, OpenRouterCatalog, OpenRouterProvider, openRouterRoutes } from '../src/ai/openrouter.js';
import type { ChatRequest, ModelSpec, Provider, StreamEvent } from '../src/ai/types.js';
import { KeyBox } from '../src/connections/keybox.js';
import { AiConnections } from '../src/connections/service.js';
import { makeTestDb } from './helpers.js';

const ISSUER = 'https://test.supabase.co/auth/v1';
const PUBLIC = 'https://example-tunnel.trycloudflare.com';
const OR_KEY = 'sk-or-v1-0123456789abcdefTESTKEY9999';
let privateKey: CryptoKey;
let verify: ReturnType<typeof jwtVerifier>;

beforeAll(async () => {
  const pair = await generateKeyPair('ES256');
  privateKey = pair.privateKey;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'ES256' };
  verify = jwtVerifier({ issuer: ISSUER, keys: createLocalJWKSet({ keys: [jwk] }) });
});

const token = (sub: string) =>
  new SignJWT({ role: 'authenticated' })
    .setProtectedHeader({ alg: 'ES256', kid: 'k1' })
    .setSubject(sub)
    .setIssuer(ISSUER)
    .setAudience('authenticated')
    .setIssuedAt()
    .setExpirationTime('1h')
    .sign(privateKey);

class Fake implements Provider {
  constructor(readonly name: 'anthropic' | 'openrouter', private readonly reply: string) {}
  calls: ModelSpec[] = [];
  async *stream(spec: ModelSpec, _req: ChatRequest): AsyncIterable<StreamEvent> {
    this.calls.push(spec);
    yield { type: 'text', text: this.reply };
    yield { type: 'done', stopReason: 'end', model: spec.model, usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 }, costUsd: 0.0123 };
  }
}

describe('KeyBox', () => {
  it('암호화한 키는 같은 사용자·공급자 맥락에서만 풀린다', () => {
    const box = new KeyBox(KeyBox.generateSecret());
    const sealed = box.seal(OR_KEY, 'u1:openrouter');
    expect(sealed).not.toContain('sk-or');
    expect(box.open(sealed, 'u1:openrouter')).toBe(OR_KEY);
    expect(() => box.open(sealed, 'u2:openrouter')).toThrow();
    expect(() => new KeyBox(KeyBox.generateSecret()).open(sealed, 'u1:openrouter')).toThrow();
  });
});

describe('OpenRouter 계정 연결', () => {
  let t: Awaited<ReturnType<typeof makeTestDb>>;
  let a: string;
  let b: string;
  let exchanged: unknown[];
  let conns: AiConnections;
  let owner: Fake;
  let ownFactoryKeys: string[];
  let app: ReturnType<typeof createApp>;
  let clock: Date;

  beforeEach(async () => {
    t = await makeTestDb();
    a = await t.addUser();
    b = await t.addUser();
    exchanged = [];
    clock = new Date('2026-12-20T03:00:00Z');
    const fakeFetch = (async (url: string, init?: RequestInit) => {
      exchanged.push({ url, body: JSON.parse(String(init?.body)) });
      return new Response(JSON.stringify({ key: OR_KEY, user_id: 'or-user-1' }), { status: 200 });
    }) as typeof fetch;
    conns = new AiConnections({ db: t.db, box: new KeyBox(KeyBox.generateSecret()), publicBaseUrl: PUBLIC, fetchImpl: fakeFetch, now: () => clock });
    owner = new Fake('anthropic', '운영자 키 답변');
    ownFactoryKeys = [];
    app = createApp({
      db: t.db,
      verify,
      router: new AiRouter({ anthropic: owner }, defaultRoutes()),
      prices: new PriceBook(),
      connections: conns,
      openRouterCatalog: { routes: async () => openRouterRoutes(['anthropic/claude-sonnet-5.5', 'google/gemini-3.8-flash']) } as OpenRouterCatalog,
      openRouterProvider: (key) => {
        ownFactoryKeys.push(key);
        return new Fake('openrouter', '내 계정 답변');
      },
      now: () => clock,
      log: () => {},
    });
  });

  const call = async (method: string, path: string, user?: string, body?: unknown) =>
    app.request(path, {
      method,
      headers: { ...(user ? { authorization: `Bearer ${await token(user)}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });

  async function connect(user: string) {
    const res = await call('POST', '/v1/ai-connections/openrouter/start', user);
    expect(res.status).toBe(200);
    const url = new URL(((await res.json()) as { url: string }).url);
    return url;
  }

  it('시작 → OpenRouter 로그인 주소(PKCE S256, 콜백, state)를 준다', async () => {
    const url = await connect(a);
    expect(url.origin + url.pathname).toBe('https://openrouter.ai/auth');
    expect(url.searchParams.get('callback_url')).toBe(`${PUBLIC}/oauth/openrouter/callback`);
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(url.searchParams.get('state')!.length).toBeGreaterThanOrEqual(32);
  });

  it('콜백 → 키를 받아 암호화 저장, 앱에는 끝 4자리만, 다른 사용자와 분리', async () => {
    const url = await connect(a);
    const state = url.searchParams.get('state')!;
    const cb = await app.request(`/oauth/openrouter/callback?code=abc123&state=${state}`);
    expect(cb.status).toBe(302);
    expect(cb.headers.get('location')).toMatch(/^aibiseo:\/\/ai-connected\?provider=openrouter&status=ok/);
    // 교환 요청에 PKCE verifier 가 들어가고, 그 해시가 처음 보낸 challenge 와 같다
    const sent = exchanged[0] as { url: string; body: { code: string; code_verifier: string } };
    expect(sent.url).toBe('https://openrouter.ai/api/v1/auth/keys');
    expect(sent.body.code).toBe('abc123');
    const { createHash } = await import('node:crypto');
    expect(createHash('sha256').update(sent.body.code_verifier).digest('base64url')).toBe(url.searchParams.get('code_challenge'));

    const listA = (await (await call('GET', '/v1/ai-connections', a)).json()) as { available: boolean; connections: { provider: string; keyHint: string }[] };
    expect(listA.available).toBe(true);
    expect(listA.connections).toEqual([expect.objectContaining({ provider: 'openrouter', keyHint: '…9999' })]);
    expect(JSON.stringify(listA)).not.toContain('sk-or');
    const listB = (await (await call('GET', '/v1/ai-connections', b)).json()) as { connections: unknown[] };
    expect(listB.connections).toEqual([]);

    // DB 에 평문이 없고, 앱 역할(authenticated)로는 암호문 열도 못 읽는다
    const raw = await t.db.asService((q) => q<{ key_ciphertext: string }>('select key_ciphertext from public.user_ai_keys'));
    expect(raw[0]!.key_ciphertext).not.toContain('sk-or');
    await expect(t.db.asUser(a, (q) => q('select key_ciphertext from public.user_ai_keys'))).rejects.toThrow();
    await expect(t.db.asUser(a, (q) => q('select * from public.ai_connect_sessions'))).rejects.toThrow();
  });

  it('같은 state 는 한 번만, 10분이 지나면 만료, 모르는 state 는 거절', async () => {
    const url = await connect(a);
    const state = url.searchParams.get('state')!;
    expect((await app.request(`/oauth/openrouter/callback?code=x&state=${state}`)).headers.get('location')).toContain('status=ok');
    expect((await app.request(`/oauth/openrouter/callback?code=x&state=${state}`)).headers.get('location')).toContain('status=error');
    expect((await app.request(`/oauth/openrouter/callback?code=x&state=${'z'.repeat(43)}`)).headers.get('location')).toContain('status=error');

    const late = (await connect(b)).searchParams.get('state')!;
    clock = new Date(clock.getTime() + 11 * 60_000);
    expect((await app.request(`/oauth/openrouter/callback?code=x&state=${late}`)).headers.get('location')).toContain('status=error');
    expect(exchanged).toHaveLength(1);
  });

  it('로그인을 취소하면(code 없음) 키를 받지 않는다', async () => {
    const state = (await connect(a)).searchParams.get('state')!;
    const res = await app.request(`/oauth/openrouter/callback?state=${state}`);
    expect(res.headers.get('location')).toContain('status=error');
    expect(exchanged).toHaveLength(0);
  });

  it('연결한 사용자는 내 키(OpenRouter)로 답하고, 실제 비용이 기록된다. 다른 사용자는 운영자 키', async () => {
    const state = (await connect(a)).searchParams.get('state')!;
    await app.request(`/oauth/openrouter/callback?code=abc&state=${state}`);

    const ra = await (await call('POST', '/v1/chat', a, { message: '안녕' })).text();
    expect(ra).toContain('내 계정 답변');
    expect(ownFactoryKeys).toEqual([OR_KEY]);
    const rb = await (await call('POST', '/v1/chat', b, { message: '안녕' })).text();
    expect(rb).toContain('운영자 키 답변');
    expect(ownFactoryKeys).toHaveLength(1);

    const usage = await t.db.asService((q) => q<{ user_id: string; provider: string; cost_usd: string }>('select user_id, provider, cost_usd from public.usage_events order by created_at'));
    expect(usage.find((u) => u.user_id === a)).toMatchObject({ provider: 'openrouter' });
    expect(Number(usage.find((u) => u.user_id === a)!.cost_usd)).toBeCloseTo(0.0123, 6);
    expect(usage.find((u) => u.user_id === b)).toMatchObject({ provider: 'anthropic' });
  });

  it('연결 해제하면 키가 지워지고 다시 운영자 키로 답한다', async () => {
    const state = (await connect(a)).searchParams.get('state')!;
    await app.request(`/oauth/openrouter/callback?code=abc&state=${state}`);
    expect((await call('DELETE', '/v1/ai-connections/openrouter', b)).status).toBe(404);
    expect((await call('DELETE', '/v1/ai-connections/openrouter', a)).status).toBe(200);
    expect(await conns.keyFor(a, 'openrouter')).toBeNull();
    expect(await (await call('POST', '/v1/chat', a, { message: '안녕' })).text()).toContain('운영자 키 답변');
  });

  it('연결 시도가 너무 많으면 막는다', async () => {
    for (let i = 0; i < 5; i++) await connect(a);
    expect((await call('POST', '/v1/ai-connections/openrouter/start', a)).status).toBe(429);
  });

  it('공개 https 주소가 없으면 연결 기능이 꺼진다', async () => {
    const off = new AiConnections({ db: t.db, box: new KeyBox(KeyBox.generateSecret()) });
    expect(off.available).toBe(false);
    await expect(off.startOpenRouter(a)).rejects.toThrow(/https/);
  });
});

describe('OpenRouter 모델 고르기·스트리밍', () => {
  it('Claude 는 이름·버전으로, GPT·Gemini 는 가장 최근 일반 모델로 고르고 변형은 뺀다', () => {
    const models = [
      { id: 'anthropic/claude-sonnet-4.6', created: 1 },
      { id: 'anthropic/claude-sonnet-5.5', created: 5 },
      { id: 'anthropic/claude-sonnet-5', created: 4 },
      { id: 'anthropic/claude-opus-5.5', created: 5 },
      { id: 'anthropic/claude-haiku-5.5', created: 5 },
      { id: 'openai/gpt-5.5', created: 10 },
      { id: 'openai/gpt-6.2-sol', created: 20 },
      { id: 'openai/gpt-6.3-astra', created: 30 },
      { id: 'openai/gpt-6.3-astra-pro', created: 31 },
      { id: 'openai/gpt-6.3-astra:batch', created: 32 },
      { id: 'openai/gpt-5.4-mini', created: 33 },
      { id: 'google/gemini-3.8-flash', created: 40 },
      { id: 'google/gemini-3.8-flash:batch', created: 41 },
      { id: 'google/gemini-4-neon', created: 50 },
      { id: 'google/gemini-4.1-pro-preview', created: 60 },
    ];
    expect(latest(models.map((m) => m.id), 'anthropic/', /sonnet/)).toBe('anthropic/claude-sonnet-5.5');
    const r = openRouterRoutes(models);
    expect(r.standard.map((s) => s.model)).toEqual(['anthropic/claude-sonnet-5.5', 'openai/gpt-6.3-astra', 'google/gemini-4-neon', 'openrouter/auto']);
    expect(r.light.map((s) => s.model)).toEqual(['anthropic/claude-haiku-5.5', 'google/gemini-3.8-flash', 'openrouter/auto']);
    expect(r.heavy[0]!.model).toBe('anthropic/claude-opus-5.5');
    expect(openRouterRoutes([]).standard.map((s) => s.model)).toEqual(['openrouter/auto']);
  });

  it('OpenAI 호환 스트림: 글자·사용량·실제 비용, 키는 Authorization 헤더로만', async () => {
    const seen: { url: string; auth: string | null }[] = [];
    const sse = [
      { id: '1', model: 'anthropic/claude-sonnet-5.5', choices: [{ index: 0, delta: { content: '안녕' } }] },
      { id: '1', model: 'anthropic/claude-sonnet-5.5', choices: [{ index: 0, delta: { content: '하세요' }, finish_reason: 'stop' }] },
      { id: '1', model: 'anthropic/claude-sonnet-5.5', choices: [], usage: { prompt_tokens: 30, completion_tokens: 4, total_tokens: 34, cost: 0.00042 } },
    ]
      .map((c) => `data: ${JSON.stringify({ object: 'chat.completion.chunk', created: 1, ...c })}\n\n`)
      .join('') + 'data: [DONE]\n\n';
    const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      const headers = new Headers(input instanceof Request ? input.headers : init?.headers);
      seen.push({ url, auth: headers.get('authorization') });
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }) as typeof fetch;
    const p = new OpenRouterProvider(OR_KEY, fakeFetch);
    const out: StreamEvent[] = [];
    for await (const e of p.stream({ provider: 'openrouter', model: 'anthropic/claude-sonnet-5.5', maxTokens: 100 }, { system: 's', messages: [{ role: 'user', content: 'hi' }] }, new AbortController().signal)) out.push(e);
    expect(out.filter((e) => e.type === 'text').map((e) => (e as { text: string }).text).join('')).toBe('안녕하세요');
    const done = out.at(-1) as Extract<StreamEvent, { type: 'done' }>;
    expect(done).toMatchObject({ type: 'done', stopReason: 'end', model: 'anthropic/claude-sonnet-5.5', costUsd: 0.00042 });
    expect(done.usage.inputTokens).toBe(30);
    expect(seen[0]!.url).toBe('https://openrouter.ai/api/v1/chat/completions');
    expect(seen[0]!.auth).toBe(`Bearer ${OR_KEY}`);
    expect(seen[0]!.url).not.toContain(OR_KEY);
  });
});
