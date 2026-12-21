import OpenAI from 'openai';
import type { ChatRequest, ModelSpec, Provider, StopReason, StreamEvent, Usage } from './types.js';
import { ZERO_USAGE } from './types.js';

export class OpenAIProvider implements Provider {
  readonly name = 'openai' as const;
  private readonly client: OpenAI;

  constructor(apiKey: string, fetchImpl?: typeof fetch) {
    this.client = new OpenAI({ apiKey, maxRetries: 2, ...(fetchImpl ? { fetch: fetchImpl } : {}) });
  }

  async *stream(spec: ModelSpec, req: ChatRequest, signal: AbortSignal): AsyncIterable<StreamEvent> {
    const stream = await this.client.responses.create(
      {
        model: spec.model,
        instructions: req.system,
        input: req.messages.map((m) => ({ role: m.role, content: m.content })),
        max_output_tokens: spec.maxTokens,
        store: false, // 대화 내용은 우리 DB 에만 둔다
        stream: true,
      },
      { signal },
    );

    let usage: Usage = ZERO_USAGE;
    let stopReason: StopReason = 'end';
    let model = spec.model;

    for await (const ev of stream) {
      if (ev.type === 'response.output_text.delta') {
        yield { type: 'text', text: ev.delta };
      } else if (ev.type === 'response.completed' || ev.type === 'response.incomplete') {
        if (ev.type === 'response.incomplete') stopReason = 'max_tokens';
        model = ev.response.model ?? model;
        const u = ev.response.usage;
        if (u) {
          // OpenAI 의 input_tokens 는 캐시 적중분을 포함한다 → 빼서 기준을 맞춘다.
          const cached = u.input_tokens_details?.cached_tokens ?? 0;
          usage = {
            inputTokens: Math.max(0, u.input_tokens - cached),
            outputTokens: u.output_tokens,
            cacheReadTokens: cached,
            cacheWriteTokens: 0,
          };
        }
      } else if (ev.type === 'response.failed') {
        throw new Error(ev.response.error?.message ?? 'OpenAI 응답 실패');
      }
    }

    yield { type: 'done', usage, stopReason, model };
  }
}
