import { describe, expect, it } from 'vitest';
import { AiRouter, clampTier, defaultRoutes, estimateTier } from '../src/ai/router.js';
import { PriceBook } from '../src/ai/pricing.js';
import { buildHistory, type MessageRow } from '../src/repo.js';
import type { Provider, StreamEvent } from '../src/ai/types.js';

const req = { system: 's', messages: [{ role: 'user' as const, content: '안녕' }] };
const done: StreamEvent = { type: 'done', stopReason: 'end', model: 'm', usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 } };

function provider(name: 'anthropic' | 'openai', behavior: 'ok' | 'fail-before' | 'fail-after'): Provider & { calls: number } {
  return {
    name,
    calls: 0,
    async *stream() {
      this.calls++;
      if (behavior === 'fail-before') throw new Error(`${name} down`);
      yield { type: 'text', text: `${name}:hello` };
      if (behavior === 'fail-after') throw new Error(`${name} broke`);
      yield done;
    },
  };
}

async function collect(it: AsyncIterable<{ event: StreamEvent }>) {
  const texts: string[] = [];
  for await (const { event } of it) if (event.type === 'text') texts.push(event.text);
  return texts;
}

describe('난이도 추정과 단계 제한', () => {
  it('짧은 인사는 light, 분석 요청은 heavy, 나머지는 standard', () => {
    expect(estimateTier('안녕!')).toBe('light');
    expect(estimateTier('이번 분기 매출 데이터를 분석해서 전략을 짜줘')).toBe('heavy');
    expect(estimateTier('내일 서울 가는데 뭐 챙기면 좋을까?')).toBe('standard');
    expect(estimateTier('가'.repeat(1300))).toBe('heavy');
  });

  it('허용 단계 밖이면 가장 높은 허용 단계로 낮춘다', () => {
    expect(clampTier('heavy', ['light', 'standard'])).toBe('standard');
    expect(clampTier('heavy', ['light', 'standard', 'heavy'])).toBe('heavy');
    expect(clampTier('standard', ['light'])).toBe('light');
  });
});

describe('AI 라우터', () => {
  it('첫 글자 전에 실패하면 다음 공급자(GPT)로 넘어간다', async () => {
    const a = provider('anthropic', 'fail-before');
    const o = provider('openai', 'ok');
    const r = new AiRouter({ anthropic: a, openai: o }, defaultRoutes('gpt-test'));
    expect(await collect(r.stream('standard', req, new AbortController().signal))).toEqual(['openai:hello']);
    expect(a.calls).toBe(1);
  });

  it('글자를 보낸 뒤 실패하면 다른 공급자로 넘어가지 않고 오류를 낸다', async () => {
    const a = provider('anthropic', 'fail-after');
    const o = provider('openai', 'ok');
    const r = new AiRouter({ anthropic: a, openai: o }, defaultRoutes('gpt-test'));
    await expect(collect(r.stream('standard', req, new AbortController().signal))).rejects.toThrow('anthropic broke');
    expect(o.calls).toBe(0);
  });

  it('키가 없는 공급자는 후보에서 빠진다', () => {
    const r = new AiRouter({ anthropic: provider('anthropic', 'ok') }, defaultRoutes('gpt-test'));
    expect(r.candidates('heavy').map((s) => s.model)).toEqual(['claude-opus-5-5']);
    const none = new AiRouter({}, defaultRoutes());
    expect(none.candidates('light')).toEqual([]);
  });

  it('단계별 기본 모델', () => {
    const routes = defaultRoutes();
    expect(routes.light[0]!.model).toBe('claude-haiku-5-5');
    expect(routes.standard[0]!.model).toBe('claude-sonnet-5-5');
    expect(routes.heavy[0]!.model).toBe('claude-opus-5-5');
  });
});

describe('비용 계산', () => {
  const prices = new PriceBook();
  it('Sonnet 5.5: 입력 1만 + 출력 1천 토큰 = $0.03', () => {
    expect(prices.cost({ inputTokens: 10_000, outputTokens: 1_000, cacheReadTokens: 0, cacheWriteTokens: 0 }, 'claude-sonnet-5-5')).toBe(0.03);
  });
  it('캐시 읽기는 싸게 계산된다', () => {
    expect(prices.cost({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 1_000_000, cacheWriteTokens: 0 }, 'claude-opus-5-5')).toBe(0.2);
  });
  it('단가를 모르는 모델은 요청 모델 단가로 추정하고, 그것도 없으면 null', () => {
    const u = { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    expect(prices.cost(u, 'unknown', 'claude-haiku-5-5')).toBe(0.1);
    expect(prices.cost(u, 'unknown')).toBeNull();
  });
});

describe('대화 기록 자르기', () => {
  const row = (role: 'user' | 'assistant', content: string): MessageRow => ({ id: '', role, content, model: null, actions: null, created_at: '' });
  it('최근 것부터 글자 수 상한까지만 보내고, 첫 메시지는 user', () => {
    const rows = [row('user', 'a'.repeat(50)), row('assistant', 'b'.repeat(50)), row('user', 'c'.repeat(10))];
    const h = buildHistory(rows, 70);
    expect(h.map((m) => m.role)).toEqual(['user']);
    expect(h[0]!.content).toBe('c'.repeat(10));
  });
  it('연속된 같은 역할은 합친다', () => {
    const h = buildHistory([row('user', '1'), row('user', '2'), row('assistant', '3')]);
    expect(h).toEqual([{ role: 'user', content: '1\n\n2' }, { role: 'assistant', content: '3' }]);
  });
});

describe('isAvailable 이 있는 공급자', () => {
  it('로그인 전에는 후보에서 빠지고, 로그인하면 바로 후보가 된다', async () => {
    const { AiRouter, defaultRoutes } = await import('../src/ai/router.js');
    let signedIn = false;
    const provider = {
      name: 'anthropic' as const,
      isAvailable: () => signedIn,
      async *stream() {
        yield { type: 'done' as const, stopReason: 'end' as const, model: 'm', usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 } };
      },
    };
    const router = new AiRouter({ anthropic: provider }, defaultRoutes());
    expect(router.candidates('standard')).toHaveLength(0);
    signedIn = true;
    expect(router.candidates('standard').length).toBeGreaterThan(0);
  });
});
