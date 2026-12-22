import { describe, expect, it } from 'vitest';
import { AnthropicProvider } from '../src/ai/anthropic.js';
import { GEMINI_AUTO, GeminiProvider, pickFlashModel } from '../src/ai/gemini.js';
import { AiRouter, defaultRoutes } from '../src/ai/router.js';
import type { StreamEvent, ToolDef } from '../src/ai/types.js';

const sse = (...chunks: unknown[]) =>
  new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\r\n\r\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });

async function all<T>(it: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const x of it) out.push(x);
  return out;
}

const req = { system: '너는 비서다', messages: [{ role: 'user' as const, content: '안녕' }] };

describe('Gemini 모델 자동 선택', () => {
  it('가장 새 Flash 를 고르고 lite·preview 는 뺀다', () => {
    expect(
      pickFlashModel(['models/gemini-3.1-flash-lite', 'models/gemini-3.6-flash', 'models/gemini-3.8-flash', 'models/gemini-3.8-flash-preview-tts', 'models/gemma-4-31b-it']),
    ).toBe('gemini-3.8-flash');
    expect(pickFlashModel(['models/gemini-2.5-pro'])).toBeNull();
  });
});

describe('GeminiProvider', () => {
  it('글자를 흘려 보내고 사용량을 맞춰 센다. 키는 주소가 아니라 헤더로만 보낸다', async () => {
    const seen: { url: string; key: string | null; body: any }[] = [];
    const f = (async (url: string, init?: RequestInit) => {
      seen.push({ url, key: new Headers(init?.headers).get('x-goog-api-key'), body: init?.body ? JSON.parse(String(init.body)) : null });
      if (url.includes('/models?')) {
        return Response.json({ models: [{ name: 'models/gemini-3.8-flash', supportedGenerationMethods: ['generateContent'] }] });
      }
      return sse(
        { candidates: [{ content: { parts: [{ text: '안녕' }] } }], modelVersion: 'gemini-3.8-flash' },
        {
          candidates: [{ content: { parts: [{ text: '하세요' }] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 100, cachedContentTokenCount: 40, candidatesTokenCount: 5, thoughtsTokenCount: 7 },
        },
      );
    }) as typeof fetch;

    const events = await all(new GeminiProvider('test-key', f).stream({ provider: 'gemini', model: GEMINI_AUTO, maxTokens: 600 }, req, new AbortController().signal));
    expect(events.filter((e) => e.type === 'text').map((e) => (e as { text: string }).text).join('')).toBe('안녕하세요');
    const done = events.at(-1) as Extract<StreamEvent, { type: 'done' }>;
    expect(done).toMatchObject({ type: 'done', stopReason: 'end', model: 'gemini-3.8-flash', usage: { inputTokens: 60, cacheReadTokens: 40, outputTokens: 12 } });
    expect(seen.every((s) => s.key === 'test-key' && !s.url.includes('test-key'))).toBe(true);
    const gen = seen.find((s) => s.url.includes(':streamGenerateContent'))!;
    expect(gen.url).toContain('/models/gemini-3.8-flash:');
    expect(gen.body.systemInstruction.parts[0].text).toBe('너는 비서다');
  });

  it('도구 호출 → 결과 전달 → 이어서 답하기, 생각 서명은 그대로 돌려준다', async () => {
    const bodies: any[] = [];
    let n = 0;
    const f = (async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init!.body)));
      n++;
      if (n === 1) {
        return sse({
          candidates: [{ content: { parts: [{ functionCall: { name: 'propose_call', args: { contact: '엄마' } }, thoughtSignature: 'sig1' }] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 3 },
        });
      }
      return sse({ candidates: [{ content: { parts: [{ text: '엄마께 전화 연결할게요.' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 6 } });
    }) as typeof fetch;

    const tool: ToolDef = {
      name: 'propose_call',
      description: '전화',
      inputSchema: { type: 'object', properties: { contact: { type: 'string' } }, required: ['contact'], additionalProperties: false },
      run: async (input) => ({ result: 'ok', action: { kind: 'call', contact: (input as { contact: string }).contact } }),
    };
    const events = await all(new GeminiProvider('k', f).stream({ provider: 'gemini', model: 'gemini-x-flash', maxTokens: 600 }, req, new AbortController().signal, [tool]));

    expect(events.find((e) => e.type === 'action')).toEqual({ type: 'action', action: { kind: 'call', contact: '엄마' } });
    expect(bodies[0].tools[0].functionDeclarations[0].parameters.additionalProperties).toBeUndefined();
    expect(bodies[1].contents[1]).toEqual({ role: 'model', parts: [{ functionCall: { name: 'propose_call', args: { contact: '엄마' } }, thoughtSignature: 'sig1' }] });
    expect(bodies[1].contents[2].parts[0].functionResponse).toEqual({ name: 'propose_call', response: { result: 'ok' } });
    expect((events.at(-1) as Extract<StreamEvent, { type: 'done' }>).usage.inputTokens).toBe(30);
  });

  it('오류 응답은 상태 코드와 함께 던진다 (키는 메시지에 없다)', async () => {
    const f = (async () => Response.json({ error: { code: 429, message: 'Resource has been exhausted' } }, { status: 429 })) as typeof fetch;
    await expect(all(new GeminiProvider('secret-key', f, []).stream({ provider: 'gemini', model: 'gemini-x-flash', maxTokens: 10 }, req, new AbortController().signal))).rejects.toMatchObject({
      status: 429,
      message: 'Resource has been exhausted',
    });
  });
});

describe('Gemini 가 붐빌 때(503)', () => {
  it('다른 모델이 남아 있으면 기다리지 않고 바로 다음 Flash 모델로 넘어가 답한다', async () => {
    const tried: string[] = [];
    const f = (async (url: string | URL) => {
      const u = String(url);
      if (u.includes('/models?')) return Response.json({ models: ['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.1-flash-lite'].map((n) => ({ name: `models/${n}`, supportedGenerationMethods: ['generateContent'] })) });
      const model = /models\/([^:]+):/.exec(u)![1]!;
      tried.push(model);
      if (model === 'gemini-3.8-flash') return Response.json({ error: { code: 503, message: 'high demand' } }, { status: 503 });
      return sse({ candidates: [{ content: { parts: [{ text: '안녕하세요' }] }, finishReason: 'STOP' }], modelVersion: model });
    }) as typeof fetch;
    const events = await all(new GeminiProvider('k', f, [0, 0]).stream({ provider: 'gemini', model: GEMINI_AUTO, maxTokens: 100 }, req, new AbortController().signal));
    expect(tried).toEqual(['gemini-3.8-flash', 'gemini-3.6-flash']);
    expect(events.filter((e) => e.type === 'text').map((e) => (e as { text: string }).text).join('')).toBe('안녕하세요');
  });

  const modelList = (names: string[]) => Response.json({ models: names.map((n) => ({ name: `models/${n}`, supportedGenerationMethods: ['generateContent'] })) });

  it('마지막 모델이면 잠깐 기다렸다 다시 보낸다', async () => {
    const tried: string[] = [];
    const f = (async (url: string | URL) => {
      const u = String(url);
      if (u.includes('/models?')) return modelList(['gemini-3.8-flash']);
      tried.push('x');
      if (tried.length < 3) return Response.json({ error: { code: 503, message: 'high demand' } }, { status: 503 });
      return sse({ candidates: [{ content: { parts: [{ text: '됐어요' }] }, finishReason: 'STOP' }] });
    }) as typeof fetch;
    const events = await all(new GeminiProvider('k', f, [0, 0]).stream({ provider: 'gemini', model: GEMINI_AUTO, maxTokens: 100 }, req, new AbortController().signal));
    expect(tried.length).toBe(3);
    expect(events.some((e) => e.type === 'text')).toBe(true);
  });

  it('무료 사용량을 다 쓴 모델(429 quota)은 바로 건너뛰고, 다음 요청부터는 뒤로 미룬다', async () => {
    const tried: string[] = [];
    const f = (async (url: string | URL) => {
      const u = String(url);
      if (u.includes('/models?')) return modelList(['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.5-flash-lite']);
      const model = /models\/([^:]+):/.exec(u)![1]!;
      tried.push(model);
      if (model === 'gemini-3.8-flash') return Response.json({ error: { code: 429, message: 'You exceeded your current quota' } }, { status: 429 });
      return sse({ candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] });
    }) as typeof fetch;
    const p = new GeminiProvider('k', f, [5000, 5000]); // 기다렸다면 테스트가 느려진다
    const spec = { provider: 'gemini' as const, model: GEMINI_AUTO, maxTokens: 100 };
    await all(p.stream(spec, req, new AbortController().signal));
    expect(tried).toEqual(['gemini-3.8-flash', 'gemini-3.6-flash']);
    tried.length = 0;
    await all(p.stream(spec, req, new AbortController().signal));
    expect(tried).toEqual(['gemini-3.6-flash']);
  });

  it('붐비는(503) 모델은 다음 질문에서 잠시 건너뛴다', async () => {
    const tried: string[] = [];
    const f = (async (url: string | URL) => {
      const u = String(url);
      if (u.includes('/models?')) return modelList(['gemini-3.8-flash', 'gemini-3.5-flash-lite']);
      const model = /models\/([^:]+):/.exec(u)![1]!;
      tried.push(model);
      if (model === 'gemini-3.8-flash') return Response.json({ error: { code: 503, message: 'high demand' } }, { status: 503 });
      return sse({ candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] });
    }) as typeof fetch;
    const p = new GeminiProvider('k', f, [5000]);
    const spec = { provider: 'gemini' as const, model: GEMINI_AUTO, maxTokens: 100 };
    await all(p.stream(spec, req, new AbortController().signal));
    await all(p.stream(spec, req, new AbortController().signal));
    expect(tried).toEqual(['gemini-3.8-flash', 'gemini-3.5-flash-lite', 'gemini-3.5-flash-lite']);
  });

  it('카드만 띄우면 끝나는 도구(reply)는 AI 를 다시 부르지 않고 마무리한다', async () => {
    let asked = 0;
    const f = (async () => {
      asked++;
      return sse({ candidates: [{ content: { parts: [{ functionCall: { name: 'phone_task', args: {} } }] }, finishReason: 'STOP' }] });
    }) as unknown as typeof fetch;
    const tool = { name: 'phone_task', description: '', inputSchema: { type: 'object' }, run: async () => ({ result: 'r', reply: '네, 바로 할게요.', action: { kind: 'phone_task' as const, command: 'c', title: 't' } }) };
    const events = await all(new GeminiProvider('k', f, []).stream({ provider: 'gemini', model: 'gemini-x-flash', maxTokens: 100 }, req, new AbortController().signal, [tool]));
    expect(asked).toBe(1);
    expect(events.map((e) => e.type)).toEqual(['action', 'text', 'done']);
  });

  it('빠른 모델들이 모두 붐비면 큰 모델 하나를 거쳐 가장 빠른 모델에 한 번 더 보낸다', async () => {
    const tried: string[] = [];
    const f = (async (u: string | URL) => {
      const url = String(u);
      if (url.includes('/models?')) return Response.json({ models: ['gemini-3.8-flash', 'gemini-3.5-flash', 'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'].map((n) => ({ name: `models/${n}`, supportedGenerationMethods: ['generateContent'] })) });
      tried.push(/models\/([^:]+):/.exec(url)![1]!);
      if (tried.length < 4) return Response.json({ error: { message: 'high demand' } }, { status: 503 });
      return new Response('data: {"candidates":[{"content":{"parts":[{"text":"네"}]},"finishReason":"STOP"}]}\n\n');
    }) as typeof fetch;
    const out: { type: string }[] = [];
    for await (const e of new GeminiProvider('k', f, [0]).stream({ provider: 'gemini', model: GEMINI_AUTO, maxTokens: 100 }, { ...req, fast: true }, new AbortController().signal)) out.push(e);
    expect(tried).toEqual(['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-3.8-flash', 'gemini-3.5-flash-lite']);
    expect(out.at(-1)!.type).toBe('done');
  });

  it('짧은 판단(fast)은 Flash Lite 를 먼저 쓴다', async () => {
    const tried: string[] = [];
    const f = (async (url: string | URL) => {
      const u = String(url);
      if (u.includes('/models?')) return modelList(['gemini-3.8-flash', 'gemini-3.5-flash-lite']);
      tried.push(/models\/([^:]+):/.exec(u)![1]!);
      return sse({ candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] });
    }) as typeof fetch;
    await all(new GeminiProvider('k', f, [0]).stream({ provider: 'gemini', model: GEMINI_AUTO, maxTokens: 100 }, { ...req, fast: true }, new AbortController().signal));
    expect(tried).toEqual(['gemini-3.5-flash-lite']);
  });

  it('응답이 멈춘 모델은 시간 제한 뒤 다음 모델로 넘어간다', async () => {
    const tried: string[] = [];
    const f = (async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      if (u.includes('/models?')) return modelList(['gemini-3.8-flash', 'gemini-3.6-flash']);
      const model = /models\/([^:]+):/.exec(u)![1]!;
      tried.push(model);
      if (model === 'gemini-3.8-flash') {
        return new Promise<Response>((_, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason)));
      }
      return sse({ candidates: [{ content: { parts: [{ text: '빨라요' }] }, finishReason: 'STOP' }] });
    }) as typeof fetch;
    const t0 = Date.now();
    const events = await all(new GeminiProvider('k', f, [0], 50).stream({ provider: 'gemini', model: GEMINI_AUTO, maxTokens: 100 }, req, new AbortController().signal));
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(tried).toEqual(['gemini-3.8-flash', 'gemini-3.6-flash']);
    expect(events.filter((e) => e.type === 'text').map((e) => (e as { text: string }).text).join('')).toBe('빨라요');
  });

  it('붐비는 게 아닌 오류(400 등)는 다시 시도하지 않는다', async () => {
    let n = 0;
    const f = (async () => (n++, Response.json({ error: { code: 400, message: 'bad' } }, { status: 400 }))) as typeof fetch;
    await expect(all(new GeminiProvider('k', f, [0, 0]).stream({ provider: 'gemini', model: 'gemini-x-flash', maxTokens: 10 }, req, new AbortController().signal))).rejects.toMatchObject({ status: 400 });
    expect(n).toBe(1);
  });
});

describe('Claude 크레딧 부족 → Gemini 로 넘어가기', () => {
  it('첫 요청은 Claude 실패 후 Gemini 가 답하고, 그다음부터는 Claude 를 건너뛴다', async () => {
    let anthropicCalls = 0;
    const anthropicFetch = (async () => {
      anthropicCalls++;
      return Response.json(
        { type: 'error', error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API.' } },
        { status: 400 },
      );
    }) as typeof fetch;
    const geminiFetch = (async () =>
      sse({ candidates: [{ content: { parts: [{ text: '제미나이 답변' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 } })) as typeof fetch;

    const router = new AiRouter(
      { anthropic: new AnthropicProvider('k', anthropicFetch), gemini: new GeminiProvider('g', geminiFetch) },
      defaultRoutes(undefined, 'gemini-x-flash'),
    );
    const run = async () => (await all(router.stream('light', req, new AbortController().signal)))
        .map((r) => r.event)
        .filter((e) => e.type === 'text')
        .map((e) => (e as { text: string }).text)
        .join('');

    expect(await run()).toBe('제미나이 답변');
    const afterFirst = anthropicCalls;
    expect(afterFirst).toBeGreaterThan(0);
    expect(await run()).toBe('제미나이 답변');
    expect(anthropicCalls).toBe(afterFirst);
  });
});
