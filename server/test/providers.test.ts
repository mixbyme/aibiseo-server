import { describe, expect, it } from 'vitest';
import { AnthropicProvider } from '../src/ai/anthropic.js';
import { OpenAIProvider } from '../src/ai/openai.js';
import type { ModelSpec, StreamEvent } from '../src/ai/types.js';

// 실제 API 를 부르지 않는다: 가짜 fetch 로 요청 내용을 확인하고 정해진 스트림을 돌려준다.
function sse(events: { event?: string; data: unknown }[]) {
  const body = events.map((e) => `${e.event ? `event: ${e.event}\n` : ''}data: ${JSON.stringify(e.data)}\n\n`).join('');
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function capture(response: () => Response) {
  const calls: { url: string; headers: Headers; body: any }[] = [];
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input instanceof Request ? input.url : input), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
    return response();
  }) as typeof fetch;
  return { f, calls };
}

async function all(it: AsyncIterable<StreamEvent>) {
  const out: StreamEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
}

const req = { system: '너는 비서다', messages: [{ role: 'user' as const, content: '안녕' }] };

describe('Claude 어댑터', () => {
  const stream = () =>
    sse([
      { event: 'message_start', data: { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-sonnet-5-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 120, output_tokens: 1, cache_read_input_tokens: 50, cache_creation_input_tokens: 0 } } } },
      { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
      { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '안녕' } } },
      { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '하세요' } } },
      { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
      { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 7 } } },
      { event: 'message_stop', data: { type: 'message_stop' } },
    ]);

  it('Sonnet: 서버 측 거절 대체, effort, 시스템 프롬프트 캐시를 요청에 넣는다', async () => {
    const { f, calls } = capture(stream);
    const spec: ModelSpec = { provider: 'anthropic', model: 'claude-sonnet-5-5', maxTokens: 1500, effort: 'low' };
    const events = await all(new AnthropicProvider('test-key', f).stream(spec, req, new AbortController().signal));

    const body = calls[0]!.body;
    expect(calls[0]!.url).toContain('/v1/messages');
    expect(calls[0]!.headers.get('anthropic-beta')).toContain('server-side-fallback-2026-07-01');
    expect(body).toMatchObject({ model: 'claude-sonnet-5-5', max_tokens: 1500, stream: true, fallbacks: 'default', output_config: { effort: 'low' } });
    expect(body.system[0]).toMatchObject({ text: '너는 비서다', cache_control: { type: 'ephemeral' } });
    expect(body.thinking).toBeUndefined();
    expect(body).not.toHaveProperty('temperature');

    expect(events.filter((e) => e.type === 'text').map((e) => (e as { text: string }).text).join('')).toBe('안녕하세요');
    expect(events.at(-1)).toEqual({ type: 'done', stopReason: 'end', model: 'claude-sonnet-5-5', usage: { inputTokens: 120, outputTokens: 7, cacheReadTokens: 50, cacheWriteTokens: 0 } });
  });

  it('Haiku: 거절 대체 없이, 생각 단계를 끈다', async () => {
    const { f, calls } = capture(stream);
    await all(new AnthropicProvider('test-key', f).stream({ provider: 'anthropic', model: 'claude-haiku-5-5', maxTokens: 600, effort: 'low' }, req, new AbortController().signal));
    expect(calls[0]!.body.thinking).toEqual({ type: 'disabled' });
    expect(calls[0]!.body.fallbacks).toBeUndefined();
    expect(calls[0]!.headers.get('anthropic-beta') ?? '').not.toContain('server-side-fallback');
  });
});

describe('GPT 어댑터', () => {
  it('Responses API 로 보내고, 캐시 적중분을 입력에서 뺀다', async () => {
    const { f, calls } = capture(() =>
      sse([
        { data: { type: 'response.output_text.delta', delta: '안녕', item_id: 'i', output_index: 0, content_index: 0, sequence_number: 1 } },
        { data: { type: 'response.output_text.delta', delta: '!', item_id: 'i', output_index: 0, content_index: 0, sequence_number: 2 } },
        { data: { type: 'response.completed', sequence_number: 3, response: { id: 'r', model: 'gpt-test', usage: { input_tokens: 100, input_tokens_details: { cached_tokens: 40 }, output_tokens: 9, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 109 } } } },
      ]),
    );
    const events = await all(new OpenAIProvider('test-key', f).stream({ provider: 'openai', model: 'gpt-test', maxTokens: 600 }, req, new AbortController().signal));
    expect(calls[0]!.url).toContain('/responses');
    expect(calls[0]!.body).toMatchObject({ model: 'gpt-test', instructions: '너는 비서다', max_output_tokens: 600, store: false, stream: true });
    expect(events.at(-1)).toEqual({ type: 'done', stopReason: 'end', model: 'gpt-test', usage: { inputTokens: 60, outputTokens: 9, cacheReadTokens: 40, cacheWriteTokens: 0 } });
    expect(events.filter((e) => e.type === 'text').length).toBe(2);
  });
});
