import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { createApp } from '../src/app.js';
import { jwtVerifier } from '../src/auth.js';
import { PriceBook } from '../src/ai/pricing.js';
import { AiRouter, defaultRoutes } from '../src/ai/router.js';
import type { ChatRequest, ModelSpec, Provider, StreamEvent } from '../src/ai/types.js';
import { makeTestDb } from './helpers.js';

const ISSUER = 'https://test.supabase.co/auth/v1';
let privateKey: CryptoKey;
let verify: ReturnType<typeof jwtVerifier>;

beforeAll(async () => {
  const pair = await generateKeyPair('ES256');
  privateKey = pair.privateKey;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'ES256' };
  verify = jwtVerifier({ issuer: ISSUER, keys: createLocalJWKSet({ keys: [jwk] }) });
});

function token(sub: string, opts: { issuer?: string; exp?: string } = {}) {
  return new SignJWT({ role: 'authenticated' })
    .setProtectedHeader({ alg: 'ES256', kid: 'k1' })
    .setSubject(sub)
    .setIssuer(opts.issuer ?? ISSUER)
    .setAudience('authenticated')
    .setIssuedAt()
    .setExpirationTime(opts.exp ?? '1h')
    .sign(privateKey);
}

class FakeProvider implements Provider {
  readonly name = 'anthropic' as const;
  requests: { spec: ModelSpec; req: ChatRequest; tools: string[] }[] = [];
  reply = '안녕하세요! 무엇을 도와드릴까요?';
  async *stream(spec: ModelSpec, req: ChatRequest, _signal?: AbortSignal, tools: { name: string }[] = []): AsyncIterable<StreamEvent> {
    this.requests.push({ spec, req, tools: tools.map((t) => t.name) });
    for (const part of this.reply.match(/.{1,5}/gu) ?? []) yield { type: 'text', text: part };
    yield { type: 'done', stopReason: 'end', model: spec.model, usage: { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0 } };
  }
}

function parseSSE(body: string) {
  return body
    .split('\n\n')
    .filter((b) => b.trim())
    .map((block) => {
      const event = /^event: (.*)$/m.exec(block)?.[1] ?? 'message';
      const data = JSON.parse(/^data: (.*)$/m.exec(block)?.[1] ?? 'null');
      return { event, data };
    });
}

describe('API', () => {
  let t: Awaited<ReturnType<typeof makeTestDb>>;
  let fake: FakeProvider;
  let app: ReturnType<typeof createApp>;
  let a: string;
  let b: string;

  beforeEach(async () => {
    t = await makeTestDb();
    fake = new FakeProvider();
    app = createApp({
      db: t.db,
      verify,
      router: new AiRouter({ anthropic: fake }, defaultRoutes()),
      prices: new PriceBook(),
      now: () => new Date('2026-12-19T03:00:00Z'),
      log: () => {},
    });
    a = await t.addUser();
    b = await t.addUser();
  });

  const call = async (method: string, path: string, user?: string, body?: unknown) =>
    app.request(path, {
      method,
      headers: {
        ...(user ? { authorization: `Bearer ${await token(user)}` } : {}),
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });

  const chat = async (user: string, body: Record<string, unknown>) => {
    const res = await call('POST', '/v1/chat', user, body);
    return { res, events: res.headers.get('content-type')?.includes('text/event-stream') ? parseSSE(await res.text()) : [] };
  };

  it('테스트 모드(UNLIMITED_TESTING)면 사용 한도가 무제한', async () => {
    const { testMode } = await import('../src/usage.js');
    testMode.unlimited = true;
    try {
      const me = await (await call('GET', '/v1/me', a)).json();
      expect(me.usage.unlimited).toBe(true);
      expect(me.usage.dailyRequestLimit).toBeGreaterThanOrEqual(1_000_000);
    } finally {
      testMode.unlimited = false;
    }
    expect((await (await call('GET', '/v1/me', a)).json()).usage.unlimited).toBe(false);
  });

  it('사진은 이번 답변에만 넘기고, 저장되는 글에는 붙였다는 표시만 남긴다', async () => {
    const photo = Buffer.from('fake-jpeg').toString('base64');
    const { events } = await chat(a, { message: '이 사진 뭐야?', attachments: [{ mime: 'image/jpeg', name: 'a.jpg', data: photo }] });
    expect(events.at(-1)!.event).toBe('done');
    const req = fake.requests.at(-1)!.req;
    expect(req.attachments).toEqual([{ mime: 'image/jpeg', name: 'a.jpg', data: photo }]);
    expect(fake.requests.at(-1)!.tools).toEqual(expect.arrayContaining(['get_weather', 'make_document', 'make_image']));
    const conv = events[0]!.data.conversationId as string;
    const msgs = await (await call('GET', `/v1/conversations/${conv}/messages`, a)).json();
    const user = msgs.messages.find((m: { role: string }) => m.role === 'user');
    expect(user.content).toBe('이 사진 뭐야?\n📎 사진 1장');
    expect(JSON.stringify(msgs)).not.toContain(photo);
    // 허용하지 않는 형식은 거절
    const bad = await call('POST', '/v1/chat', a, { message: 'x', attachments: [{ mime: 'video/mp4', name: 'v.mp4', data: photo }] });
    expect(bad.status).toBe(400);
  });

  it('사진을 붙인 대화는 64KB 보다 커도 받는다', async () => {
    const big = Buffer.alloc(300_000, 1).toString('base64');
    const { res } = await chat(a, { message: '봐 줘', attachments: [{ mime: 'image/png', name: 'b.png', data: big }] });
    expect(res.status).toBe(200);
  });

  it('쿠팡을 연결한 사용자에게만 장보기 도구를 준다', async () => {
    await chat(a, { message: '생수 사 줘' });
    expect(fake.requests.at(-1)!.tools).not.toContain('propose_purchase');
    expect(fake.requests.at(-1)!.req.system).toContain('쿠팡을 연결하면');
    await chat(a, { message: '생수 사 줘', services: ['coupang'] });
    expect(fake.requests.at(-1)!.tools).toContain('propose_purchase');
    expect(fake.requests.at(-1)!.req.system).toContain('쿠팡이 연결돼 있다');
    expect((await chat(a, { message: '생수', services: ['evil'] })).res.status).toBe(400);
  });

  it('토큰이 없거나 잘못되면 401', async () => {
    expect((await app.request('/v1/me')).status).toBe(401);
    expect((await app.request('/v1/me', { headers: { authorization: 'Bearer abc' } })).status).toBe(401);
    const wrongIssuer = await token(a, { issuer: 'https://evil.example/auth/v1' });
    expect((await app.request('/v1/me', { headers: { authorization: `Bearer ${wrongIssuer}` } })).status).toBe(401);
    const expired = await token(a, { exp: '-1m' });
    expect((await app.request('/v1/me', { headers: { authorization: `Bearer ${expired}` } })).status).toBe(401);
  });

  it('키 없이 대화: 답변이 스트리밍되고, 대화·사용량이 저장된다', async () => {
    const { res, events } = await chat(a, { message: '내일 서울 가는데 뭐 챙기면 좋을까?' });
    expect(res.status).toBe(200);
    expect(events[0]).toMatchObject({ event: 'start', data: { tier: 'standard' } });
    const text = events.filter((e) => e.event === 'delta').map((e) => e.data.text).join('');
    expect(text).toBe(fake.reply);
    expect(events.at(-1)).toMatchObject({ event: 'done', data: { model: 'claude-sonnet-5-5', refused: false } });

    // AI 에 보낸 내용: 오늘 날짜(한국 시간)가 시스템 프롬프트에 들어간다
    expect(fake.requests[0]!.req.system).toContain('2026-12-19 (토)');

    const conversationId = events[0]!.data.conversationId;
    const msgs = await (await call('GET', `/v1/conversations/${conversationId}/messages`, a)).json();
    expect(msgs.messages.map((m: { role: string }) => m.role)).toEqual(['user', 'assistant']);

    const usage = await t.db.asService((q) => q<{ model: string; cost_usd: string; status: string }>('select model, cost_usd, status from public.usage_events'));
    expect(usage).toHaveLength(1);
    expect(usage[0]).toMatchObject({ model: 'claude-sonnet-5-5', status: 'ok' });
    expect(Number(usage[0]!.cost_usd)).toBeCloseTo(0.004); // 1000*2 + 200*10 / 1e6

    const me = await (await call('GET', '/v1/me', a)).json();
    expect(me.usage.todayRequests).toBe(1);
    expect(me.plan).toBeUndefined();
    expect(me.usage.dailyRequestLimit).toBe(100);
  });

  it('같은 대화를 이어가면 이전 내용이 AI 에 함께 간다', async () => {
    const first = await chat(a, { message: '내 이름은 용호야' });
    const conversationId = first.events[0]!.data.conversationId;
    await chat(a, { message: '내 이름이 뭐라고?', conversationId });
    const sent = fake.requests[1]!.req.messages;
    expect(sent.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(sent[0]!.content).toBe('내 이름은 용호야');
  });

  it('다른 사용자의 대화는 API 로도 볼 수 없고, 이어 쓸 수도 지울 수도 없다', async () => {
    const first = await chat(a, { message: 'A의 비밀' });
    const conversationId = first.events[0]!.data.conversationId;
    expect((await call('GET', `/v1/conversations/${conversationId}/messages`, b)).status).toBe(404);
    expect((await chat(b, { message: '끼어들기', conversationId })).res.status).toBe(404);
    expect((await call('DELETE', `/v1/conversations/${conversationId}`, b)).status).toBe(404);
    expect((await (await call('GET', '/v1/conversations', b)).json()).conversations).toEqual([]);
    expect(fake.requests).toHaveLength(1);
  });

  it('되돌리기: 고른 요청과 그 뒤의 대화만 지우고, AI 도 잊는다. 남의 대화는 못 지운다', async () => {
    const first = await chat(a, { message: '첫 요청' });
    const conversationId = first.events[0]!.data.conversationId;
    const second = await chat(a, { message: '둘째 요청', conversationId });
    await chat(a, { message: '셋째 요청', conversationId });
    const target = `/v1/conversations/${conversationId}/messages/${second.events[0]!.data.userMessageId}`;
    expect((await call('DELETE', target, b)).status).toBe(404);
    const res = await call('DELETE', target, a);
    expect((await res.json()).deleted).toBe(4);
    const left = await (await call('GET', `/v1/conversations/${conversationId}/messages`, a)).json();
    expect(left.messages.map((m: { role: string }) => m.role)).toEqual(['user', 'assistant']);
    expect((await call('DELETE', target, a)).status).toBe(404);
    await chat(a, { message: '다시', conversationId });
    expect(JSON.stringify(fake.requests.at(-1)!.req.messages)).not.toContain('둘째 요청');
  });

  it('모든 대화 삭제는 내 대화만 지운다', async () => {
    await chat(a, { message: 'A 대화' });
    await chat(b, { message: 'B 대화' });
    const res = await call('DELETE', '/v1/conversations', a);
    expect((await res.json()).deleted).toBe(1);
    expect((await (await call('GET', '/v1/conversations', a)).json()).conversations).toEqual([]);
    expect((await (await call('GET', '/v1/conversations', b)).json()).conversations).toHaveLength(1);
  });

  it('어려운 요청은 Opus, 보통 요청은 Sonnet 을 쓴다', async () => {
    await chat(a, { message: '우리 가게 매출을 분석해서 전략을 세워줘' });
    await chat(a, { message: '내일 서울 가는데 뭐 챙기면 좋을까?' });
    expect(fake.requests.map((r) => r.spec.model)).toEqual(['claude-opus-5-5', 'claude-sonnet-5-5']);
  });

  it('하루 한도를 넘으면 AI 를 부르지 않고 429', async () => {
    await t.db.asService((q) =>
      q(`insert into public.usage_events (user_id, provider, model, tier, status, cost_usd)
         select $1, 'anthropic', 'claude-haiku-5-5', 'light', 'ok', 0 from generate_series(1, 100)`, [a]),
    );
    const { res } = await chat(a, { message: '안녕' });
    expect(res.status).toBe(429);
    expect((await res.json()).error.code).toBe('daily_limit');
    expect(fake.requests).toHaveLength(0);
  });

  it('월 비용 한도를 넘으면 429', async () => {
    await t.db.asService((q) =>
      q(`insert into public.usage_events (user_id, provider, model, tier, status, cost_usd)
         values ($1, 'anthropic', 'claude-sonnet-5-5', 'standard', 'ok', 1.01)`, [a]),
    );
    const { res } = await chat(a, { message: '안녕' });
    expect(res.status).toBe(429);
    expect((await res.json()).error.code).toBe('monthly_limit');
  });

  it('AI 가 보여 준 확인 카드(action)가 SSE 로 오고 대화 기록에 저장된다', async () => {
    const withAction: Provider = {
      name: 'anthropic',
      async *stream() {
        yield { type: 'action', action: { kind: 'message', contact: '아내', body: '오늘 조금 늦을 것 같아.' } };
        yield { type: 'text', text: '아내에게 보낼 문자를 준비했어요.' };
        yield { type: 'done', stopReason: 'end', model: 'claude-sonnet-5-5', usage: { inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 } };
      },
    };
    const app2 = createApp({ db: t.db, verify, router: new AiRouter({ anthropic: withAction }, defaultRoutes()), prices: new PriceBook(), log: () => {} });
    const res = await app2.request('/v1/chat', {
      method: 'POST',
      headers: { authorization: `Bearer ${await token(a)}`, 'content-type': 'application/json' },
      body: JSON.stringify({ message: '아내한테 오늘 늦는다고 문자 보내줘' }),
    });
    const events = parseSSE(await res.text());
    expect(events.find((e) => e.event === 'action')!.data).toEqual({ kind: 'message', contact: '아내', body: '오늘 조금 늦을 것 같아.' });
    const msgs = await (await call('GET', `/v1/conversations/${events[0]!.data.conversationId}/messages`, a)).json();
    expect(msgs.messages[1].actions).toEqual([{ kind: 'message', contact: '아내', body: '오늘 조금 늦을 것 같아.' }]);
  });

  it('AI 에 보내는 마지막 메시지에 현재 시각이 붙는다', async () => {
    await chat(a, { message: '1시간 뒤에 알려줘' });
    expect(fake.requests[0]!.req.messages.at(-1)!.content).toMatch(/^\[지금 2026-12-19 \(토\) 12:00, 한국 시간\]\n1시간 뒤에 알려줘$/);
  });

  it('잘못된 입력은 400', async () => {
    expect((await chat(a, { message: '' })).res.status).toBe(400);
    expect((await chat(a, { message: '가'.repeat(4001) })).res.status).toBe(400);
    expect((await chat(a, { message: '안녕', conversationId: 'not-a-uuid' })).res.status).toBe(400);
  });

  it('AI 가 모두 실패하면 error 이벤트를 보내고, 실패는 하루 횟수에 세지 않는다', async () => {
    const broken: Provider = { name: 'anthropic', async *stream() { throw new Error('down'); } };
    const app2 = createApp({ db: t.db, verify, router: new AiRouter({ anthropic: broken }, defaultRoutes()), prices: new PriceBook(), log: () => {} });
    const res = await app2.request('/v1/chat', {
      method: 'POST',
      headers: { authorization: `Bearer ${await token(a)}`, 'content-type': 'application/json' },
      body: JSON.stringify({ message: '안녕' }),
    });
    const events = parseSSE(await res.text());
    expect(events.at(-1)!.event).toBe('error');
    const me = await (await call('GET', '/v1/me', a)).json();
    expect(me.usage.todayRequests).toBe(0);
  });
});

describe('describeAiError', () => {
  it('크레딧 부족·키 오류·혼잡을 구분하고 키를 노출하지 않는다', async () => {
    const { describeAiError } = await import('../src/app.js');
    expect(describeAiError(Object.assign(new Error('400 Your credit balance is too low to access the Anthropic API.'), { status: 400 })).code).toBe('ai_credit');
    expect(describeAiError(Object.assign(new Error('invalid x-api-key'), { status: 401 })).code).toBe('ai_auth');
    expect(describeAiError(Object.assign(new Error('rate limit'), { status: 429 })).code).toBe('ai_rate_limit');
    expect(describeAiError(new Error('boom')).code).toBe('ai_error');
  });
});
