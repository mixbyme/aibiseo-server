import { createHmac } from 'node:crypto';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { jwtVerifier } from '../src/auth.js';
import { PriceBook } from '../src/ai/pricing.js';
import { AiRouter, defaultRoutes } from '../src/ai/router.js';
import { ZERO_USAGE, type ChatRequest, type ModelSpec, type Provider, type StreamEvent, type ToolDef } from '../src/ai/types.js';
import { RouterCallBrain, toMessages, type BrainEvent, type CallBrain, type CallTurn } from '../src/calls/brain.js';
import { displayKoreanNumber, normalizeKoreanNumber } from '../src/calls/phone.js';
import { CallService } from '../src/calls/service.js';
import { RelaySession } from '../src/calls/session.js';
import { validTwilioSignature, type CreateCallParams, type Telephony } from '../src/calls/twilio.js';
import { localAuth } from '../local/local-auth.js';
import { makeTestDb } from './helpers.js';

describe('전화번호 검사', () => {
  it('한국 번호를 국제 형식으로 바꾼다', () => {
    expect(normalizeKoreanNumber('010-1234-5678')).toEqual({ ok: true, e164: '+821012345678' });
    expect(normalizeKoreanNumber('02-123-4567')).toEqual({ ok: true, e164: '+8221234567' });
    expect(normalizeKoreanNumber('+82 10 1234 5678')).toEqual({ ok: true, e164: '+821012345678' });
    expect(normalizeKoreanNumber('1588-1234')).toEqual({ ok: true, e164: '+8215881234' });
    expect(displayKoreanNumber('+821012345678')).toBe('010-1234-5678');
    expect(displayKoreanNumber('+8221234567')).toBe('02-123-4567');
  });
  it('긴급·특수·유료·국제 번호는 막는다', () => {
    for (const n of ['112', '119', '114', '060-700-1234', '+1 415 555 0100', '001-1-415-555-0100', 'abc']) {
      expect(normalizeKoreanNumber(n).ok, n).toBe(false);
    }
  });
});

describe('Twilio 서명', () => {
  it('URL + 정렬된 파라미터의 HMAC-SHA1 을 확인한다', () => {
    const url = 'https://example.com/twilio/calls/1/status';
    const params = { CallStatus: 'completed', CallSid: 'CA1' };
    const sig = createHmac('sha1', 'tok').update(url + 'CallSidCA1CallStatuscompleted').digest('base64');
    expect(validTwilioSignature('tok', url, params, sig)).toBe(true);
    expect(validTwilioSignature('tok', url, { ...params, CallStatus: 'busy' }, sig)).toBe(false);
    expect(validTwilioSignature('tok', url, params, undefined)).toBe(false);
  });
});

/** 각 응답을 순서대로 돌려주는 가짜 AI */
class FakeBrain implements CallBrain {
  readonly model = 'claude-haiku-5-5';
  seen: CallTurn[][] = [];
  constructor(private readonly script: BrainEvent[][]) {}
  async *reply(_ctx: unknown, transcript: CallTurn[]) {
    this.seen.push([...transcript]);
    for (const ev of this.script.shift() ?? [{ type: 'text' as const, text: '네.' }]) yield ev;
  }
  async summarize() {
    return { summary: '요약: 예약 확인', outcome: 'success' as const };
  }
  usage() {
    return { ...ZERO_USAGE, inputTokens: 100, outputTokens: 20 };
  }
}

describe('서버 AI 로 통화(Claude 크레딧이 없어도 Gemini 로)', () => {
  /** 도구를 부르는 가짜 Gemini: 말하고 → 도구 실행 → (end_call 뒤엔 다음 요청을 못 하게 끊겨야 한다) */
  class ToolFake implements Provider {
    readonly name = 'gemini' as const;
    steps = 0;
    constructor(private readonly script: { text?: string; tool?: [string, unknown] }[]) {}
    async *stream(_s: ModelSpec, _r: ChatRequest, signal: AbortSignal, tools: ToolDef[] = []): AsyncIterable<StreamEvent> {
      for (const step of this.script) {
        if (signal.aborted) throw new Error('aborted');
        this.steps++;
        if (step.text) yield { type: 'text', text: step.text };
        if (step.tool) await tools.find((t) => t.name === step.tool![0])!.run(step.tool[1]);
        await Promise.resolve();
      }
      yield { type: 'done', stopReason: 'end', model: 'gemini-3.5-flash-lite', usage: { ...ZERO_USAGE, inputTokens: 10, outputTokens: 5 } };
    }
  }
  const ctx = { targetName: '식당', goal: '내일 7시 2명 예약', now: new Date() };
  const collect = async (brain: RouterCallBrain) => {
    const out: BrainEvent[] = [];
    for await (const e of brain.reply(ctx, [{ who: 'them', text: '여보세요', at: '' }], new AbortController().signal)) out.push(e);
    return out;
  };

  it('말한 뒤 end_call 이면 통화를 끝내고, 그 뒤 AI 에게 더 묻지 않는다', async () => {
    const fake = new ToolFake([{ text: '감사합니다. 좋은 하루 되세요.', tool: ['end_call', { summary: '예약 완료', outcome: 'success' }] }, { text: '더 말함' }]);
    const brain = new RouterCallBrain(new AiRouter({ gemini: fake }, defaultRoutes(undefined, 'gemini-auto')));
    const out = await collect(brain);
    expect(out).toEqual([
      { type: 'text', text: '감사합니다. 좋은 하루 되세요.' },
      { type: 'end', summary: '예약 완료', outcome: 'success' },
    ]);
    expect(fake.steps).toBe(1);
  });

  it('ARS 번호 누르기', async () => {
    const fake = new ToolFake([{ tool: ['send_digits', { digits: '2' }] }]);
    const out = await collect(new RouterCallBrain(new AiRouter({ gemini: fake }, defaultRoutes(undefined, 'gemini-auto'))));
    expect(out).toContainEqual({ type: 'digits', digits: '2' });
  });
});

describe('통화 진행(ConversationRelay)', () => {
  it('상대 말 → AI 답을 글자로 보내고, 끝나면 요약을 저장하고 end 를 보낸다', async () => {
    const sent: Record<string, unknown>[] = [];
    const saved: CallTurn[] = [];
    let result: unknown;
    const brain = new FakeBrain([
      [{ type: 'text', text: '내일 저녁 일곱 시, ' }, { type: 'text', text: '네 명 예약 가능할까요?' }],
      [{ type: 'text', text: '감사합니다. 좋은 하루 보내세요.' }, { type: 'end', summary: '내일 19시 4명 예약 확정', outcome: 'success' }],
    ]);
    const s = new RelaySession({
      ctx: { targetName: '한식당', goal: '내일 19시 4명 예약', now: new Date() },
      greeting: '안녕하세요, AI 비서입니다.',
      brain,
      send: (m) => sent.push(m),
      store: {
        append: async (t) => void saved.push(...t),
        replaceLastAi: async () => {},
        setInProgress: async () => {},
        setResult: async (summary, outcome) => void (result = { summary, outcome }),
        closed: async () => {},
      },
    });
    await s.onMessage(JSON.stringify({ type: 'setup', callSid: 'CA1' }));
    await s.onMessage(JSON.stringify({ type: 'prompt', voicePrompt: '네 여보세요', last: true }));
    await s.onMessage(JSON.stringify({ type: 'prompt', voicePrompt: '네 가능합니다', last: true }));
    await s.onClose();

    expect(sent.filter((m) => m.type === 'text').map((m) => m.token).join('')).toBe(
      '내일 저녁 일곱 시, 네 명 예약 가능할까요?감사합니다. 좋은 하루 보내세요.',
    );
    expect(sent.at(-1)).toMatchObject({ type: 'end' });
    expect(result).toEqual({ summary: '내일 19시 4명 예약 확정', outcome: 'success' });
    expect(saved.map((t) => t.who)).toEqual(['ai', 'them', 'ai', 'them', 'ai']);
    // AI 는 이전 대화 전체를 보고 답한다
    expect(brain.seen[1]!.map((t) => t.text)).toContain('네 가능합니다');
  });

  it('ARS 에서는 번호를 누른다', async () => {
    const sent: Record<string, unknown>[] = [];
    const s = new RelaySession({
      ctx: { targetName: '통신사', goal: '요금제 문의', now: new Date() },
      greeting: '안녕하세요',
      brain: new FakeBrain([[{ type: 'digits', digits: '2' }]]),
      send: (m) => sent.push(m),
      store: { append: async () => {}, replaceLastAi: async () => {}, setInProgress: async () => {}, setResult: async () => {}, closed: async () => {} },
    });
    await s.onMessage(JSON.stringify({ type: 'prompt', voicePrompt: '요금 문의는 2번을 눌러주세요', last: true }));
    expect(sent).toContainEqual({ type: 'sendDigits', digits: '2' });
  });

  it('Claude 대화 형식: 첫 메시지는 user, 같은 쪽 말은 합친다', () => {
    const at = '';
    const m = toMessages([
      { who: 'ai', text: '안녕하세요', at },
      { who: 'them', text: '네', at },
      { who: 'them', text: '말씀하세요', at },
    ]);
    expect(m.map((x) => x.role)).toEqual(['user', 'assistant', 'user']);
    expect(m[2]!.content).toBe('네\n말씀하세요');
  });
});

class FakeTelephony implements Telephony {
  calls: CreateCallParams[] = [];
  hungUp: string[] = [];
  async createCall(p: CreateCallParams) {
    this.calls.push(p);
    return { sid: `CA${this.calls.length}` };
  }
  async hangup(sid: string) {
    this.hungUp.push(sid);
  }
  validSignature(url: string, params: Record<string, string>, sig: string | undefined) {
    return validTwilioSignature('tok', url, params, sig);
  }
}

const issuer = 'http://test-mac.local:8787/auth/v1';
const secret = 'test-secret-test-secret-test-secret-1234';
const BASE = 'https://abc.example.com';

describe('AI 대신 전화 API', () => {
  let t: Awaited<ReturnType<typeof makeTestDb>>;
  let app: Hono;
  let tel: FakeTelephony;
  let service: CallService;

  const setup = (opts: { configured?: boolean } = {}) => {
    tel = new FakeTelephony();
    service = new CallService({
      db: t.db,
      prices: new PriceBook(),
      ...(opts.configured === false ? {} : { telephony: tel, brainFactory: () => new FakeBrain([]), publicBaseUrl: BASE }),
      log: () => {},
    });
    app = new Hono();
    app.route('/auth/v1', localAuth({ pg: t.pg, issuer, jwtSecret: secret, publishableKey: 'k', clientIp: () => '1' }));
    app.route('/', createApp({
      db: t.db,
      verify: jwtVerifier({ issuer, keys: async () => { throw new Error('x'); }, hsSecret: secret }),
      router: new AiRouter({}, defaultRoutes()),
      prices: new PriceBook(),
      calls: service,
      log: () => {},
    }));
  };

  beforeEach(async () => {
    t = await makeTestDb();
    setup();
  });
  afterEach(() => t.db.close());

  const signup = async () =>
    (await (await app.request('/auth/v1/signup', { method: 'POST', headers: { apikey: 'k', 'content-type': 'application/json' }, body: '{}' })).json()) as {
      access_token: string;
      user: { id: string };
    };
  const api = (tok: string, method: string, path: string, body?: unknown) =>
    app.request(path, {
      method,
      headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  const twilio = (path: string, params: Record<string, string>, sign = true) => {
    const sig = createHmac('sha1', 'tok').update(BASE + path + Object.keys(params).sort().map((k) => k + params[k]).join('')).digest('base64');
    return app.request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', ...(sign ? { 'x-twilio-signature': sig } : {}) },
      body: new URLSearchParams(params).toString(),
    });
  };

  it('전화를 걸고, Twilio 에 한국어 ConversationRelay 와 AI 고지 인사를 보낸다', async () => {
    const a = await signup();
    const res = await api(a.access_token, 'POST', '/v1/calls', { to: '02-123-4567', targetName: '한식당', goal: '내일 19시 4명 예약', callerName: '용호' });
    expect(res.status).toBe(201);
    const { call } = await res.json();
    expect(call).toMatchObject({ status: 'dialing', to: '02-123-4567', targetName: '한식당' });
    const p = tel.calls[0]!;
    expect(p.to).toBe('+8221234567');
    expect(p.statusCallback).toBe(`${BASE}/twilio/calls/${call.id}/status`);
    expect(p.twiml).toContain('language="ko-KR"');
    expect(p.twiml).toContain(`wss://abc.example.com/twilio/relay/${call.id}/`);
    expect(p.twiml).toContain('용호 고객님을 대신해 전화드린 AI 비서입니다');
    expect(p.timeLimitSec).toBe(300);
  });

  it('긴급 번호, 동시 통화, 하루 한도를 막는다', async () => {
    const a = await signup();
    expect((await api(a.access_token, 'POST', '/v1/calls', { to: '119', targetName: '소방서', goal: '신고' })).status).toBe(400);
    expect((await api(a.access_token, 'POST', '/v1/calls', { to: '010-1111-2222', targetName: 'A', goal: '안부 묻기' })).status).toBe(201);
    expect((await api(a.access_token, 'POST', '/v1/calls', { to: '010-1111-3333', targetName: 'B', goal: '안부 묻기' })).status).toBe(409);
    await t.db.asService((q) => q("update public.phone_calls set status = 'completed'"));
    await t.db.asService((q) => q("update public.plans set daily_ai_call_limit = 1"));
    const r = await api(a.access_token, 'POST', '/v1/calls', { to: '010-1111-3333', targetName: 'B', goal: '안부 묻기' });
    expect(r.status).toBe(429);
    expect(tel.calls).toHaveLength(1);
  });

  it('설정이 없으면 전화를 걸지 않고 503 으로 알려 준다', async () => {
    setup({ configured: false });
    const a = await signup();
    const r = await api(a.access_token, 'POST', '/v1/calls', { to: '010-1111-2222', targetName: 'A', goal: '안부 묻기' });
    expect(r.status).toBe(503);
    expect((await r.json()).error.code).toBe('ai_call_not_configured');
    const me = await (await api(a.access_token, 'GET', '/v1/me')).json();
    expect(me.aiCall).toEqual({ available: false, todayCalls: 0, dailyLimit: 5 });
  });

  it('서명 없는 웹훅은 거절하고, 완료 알림이면 요약을 만들어 대화에 남긴다', async () => {
    const a = await signup();
    const conv = await t.db.asUser(a.user.id, (q) => q<{ id: string }>("insert into public.conversations (title) values ('예약') returning id"));
    const { call } = await (await api(a.access_token, 'POST', '/v1/calls', {
      to: '02-123-4567', targetName: '한식당', goal: '예약', conversationId: conv[0]!.id,
    })).json();
    const path = `/twilio/calls/${call.id}/status`;
    expect((await twilio(path, { CallStatus: 'completed', CallDuration: '65' }, false)).status).toBe(401);

    await t.db.asService((q) =>
      q(`update public.phone_calls set transcript = $2::jsonb where id = $1`, [call.id, JSON.stringify([{ who: 'them', text: '네 예약됐어요', at: '' }])]),
    );
    expect((await twilio(path, { CallStatus: 'completed', CallDuration: '65' })).status).toBe(204);
    const done = (await (await api(a.access_token, 'GET', `/v1/calls/${call.id}`)).json()).call;
    expect(done).toMatchObject({ status: 'completed', summary: '요약: 예약 확인', outcome: 'success', durationSec: 65 });
    const msgs = await (await api(a.access_token, 'GET', `/v1/conversations/${conv[0]!.id}/messages`)).json();
    expect(msgs.messages.at(-1).content).toMatch(/^📞 .+에 전화(해 봤어요|했지만)/);
    const cost = await t.db.asService((q) => q<{ cost_usd: string }>("select cost_usd from public.usage_events where provider = 'twilio'"));
    expect(Number(cost[0]!.cost_usd)).toBeCloseTo(0.3); // 2분 × 0.15
    // 같은 알림이 다시 와도 한 번만 처리
    await twilio(path, { CallStatus: 'completed', CallDuration: '65' });
    const again = await (await api(a.access_token, 'GET', `/v1/conversations/${conv[0]!.id}/messages`)).json();
    expect(again.messages).toHaveLength(msgs.messages.length);
  });

  it('받지 않으면 그렇게 알려 주고, 다른 사용자의 통화는 볼 수도 끊을 수도 없다', async () => {
    const a = await signup();
    const b = await signup();
    const { call } = await (await api(a.access_token, 'POST', '/v1/calls', { to: '010-1111-2222', targetName: 'A', goal: '안부' })).json();
    expect((await api(b.access_token, 'GET', `/v1/calls/${call.id}`)).status).toBe(404);
    expect((await api(b.access_token, 'POST', `/v1/calls/${call.id}/hangup`)).status).toBe(404);
    expect(tel.hungUp).toEqual([]);
    await twilio(`/twilio/calls/${call.id}/status`, { CallStatus: 'no-answer' });
    const done = (await (await api(a.access_token, 'GET', `/v1/calls/${call.id}`)).json()).call;
    expect(done).toMatchObject({ status: 'no_answer', summary: '상대가 전화를 받지 않았어요.', outcome: 'failed' });
  });

  it('음성 연결은 맞는 토큰으로 한 번만 열린다', async () => {
    const a = await signup();
    const { call } = await (await api(a.access_token, 'POST', '/v1/calls', { to: '010-1111-2222', targetName: 'A', goal: '안부' })).json();
    const token = /relay\/[0-9a-f-]+\/([A-Za-z0-9_-]+)"/.exec(tel.calls[0]!.twiml)![1]!;
    expect(await service.openRelay(call.id, 'wrong-token-wrong-token', () => {})).toBeNull();
    expect(await service.openRelay(call.id, token, () => {})).not.toBeNull();
    expect(await service.openRelay(call.id, token, () => {})).toBeNull();
  });
});
