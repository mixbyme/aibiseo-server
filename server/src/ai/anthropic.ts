import Anthropic from '@anthropic-ai/sdk';
import type { BetaMessageParam, BetaToolResultBlockParam } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import { addUsage, ZERO_USAGE, type ChatRequest, type ModelSpec, type Provider, type StopReason, type StreamEvent, type ToolDef, type Usage } from './types.js';

/** 서버 측 거절 대체(fallbacks: "default")를 지원하는 모델. Haiku 5.5 는 지원하지 않는다. */
const SERVER_FALLBACK_MODELS = new Set(['claude-opus-5-5', 'claude-sonnet-5-5']);

/** 도구 호출 → 결과 → 이어서 답하기를 최대 몇 번 반복할지 (비용 상한). */
const MAX_TOOL_STEPS = 4;

export class AnthropicProvider implements Provider {
  readonly name = 'anthropic' as const;
  private _client: Anthropic | null = null;
  private readonly makeClient: () => Anthropic;
  private readonly availableCheck: (() => boolean) | null;

  /**
   * apiKey 를 주면 그 키만 쓴다(운영 서버).
   * apiKey 가 없으면 SDK 기본 순서(ANTHROPIC_API_KEY → ANTHROPIC_AUTH_TOKEN → `ant auth login` 프로필)를 쓰고,
   * availableCheck 로 지금 로그인돼 있는지 확인한다(로컬 개발: 서버를 켠 뒤에 로그인해도 바로 쓰인다).
   */
  constructor(apiKey: string | null, fetchImpl?: typeof fetch, availableCheck?: () => boolean) {
    const extra = fetchImpl ? { fetch: fetchImpl } : {};
    this.makeClient = apiKey ? () => new Anthropic({ apiKey, maxRetries: 2, ...extra }) : () => new Anthropic({ maxRetries: 2, ...extra });
    this.availableCheck = apiKey ? null : (availableCheck ?? null);
  }

  /** 크레딧이 바닥나면 한동안 후보에서 빼서, 매 요청마다 실패를 기다리지 않고 바로 다른 공급자로 간다. */
  private creditBlockedUntil = 0;
  static readonly CREDIT_RETRY_MS = 60 * 60 * 1000;

  /** 크레딧 부족으로 잠시 쉬는 중인지(안내 문구용). */
  isCreditBlocked(): boolean {
    return Date.now() < this.creditBlockedUntil;
  }

  isAvailable(): boolean {
    if (Date.now() < this.creditBlockedUntil) return false;
    return this.availableCheck ? this.availableCheck() : true;
  }

  private get client(): Anthropic {
    this._client ??= this.makeClient();
    return this._client;
  }

  /** 인증 정보를 못 찾았으면 다음 요청 때 클라이언트를 새로 만든다(그 사이 로그인했을 수 있다). */
  private resetOnCredentialError(err: unknown) {
    if (err instanceof Anthropic.AuthenticationError || (err instanceof Error && err.name === 'CredentialsError')) this._client = null;
  }

  async *stream(spec: ModelSpec, req: ChatRequest, signal: AbortSignal, tools: ToolDef[] = []): AsyncIterable<StreamEvent> {
    try {
      yield* this.streamOnce(spec, req, signal, tools);
    } catch (err) {
      this.resetOnCredentialError(err);
      if (err instanceof Error && /credit balance is too low/i.test(err.message)) {
        this.creditBlockedUntil = Date.now() + AnthropicProvider.CREDIT_RETRY_MS;
      }
      throw err;
    }
  }

  private async *streamOnce(spec: ModelSpec, req: ChatRequest, signal: AbortSignal, tools: ToolDef[]): AsyncIterable<StreamEvent> {
    const fallback = SERVER_FALLBACK_MODELS.has(spec.model);
    const messages: BetaMessageParam[] = req.messages.map((m) => ({ role: m.role, content: m.content }));
    let usage: Usage = ZERO_USAGE;
    let model = spec.model;
    let wroteText = false;

    for (let step = 0; step < MAX_TOOL_STEPS; step++) {
      const stream = this.client.beta.messages.stream(
        {
          model: spec.model,
          max_tokens: spec.maxTokens,
          // 시스템 프롬프트는 하루 동안 바뀌지 않으므로 캐시해 입력 비용을 줄인다.
          system: [{ type: 'text', text: req.system, cache_control: { type: 'ephemeral' } }],
          messages,
          ...(tools.length
            ? { tools: tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema as never })) }
            : {}),
          ...(spec.effort ? { output_config: { effort: spec.effort } } : {}),
          // 가벼운 대화(Haiku)는 생각 단계를 꺼서 첫 글자가 빨리 나오게 한다.
          ...(spec.model === 'claude-haiku-5-5' ? { thinking: { type: 'disabled' as const } } : {}),
          ...(fallback ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const } : {}),
        },
        { signal },
      );

      let stepText = false;
      for await (const ev of stream) {
        if (ev.type === 'content_block_delta' && ev.delta.type === 'text_delta') {
          if (!stepText && wroteText) yield { type: 'text', text: '\n\n' };
          stepText = true;
          wroteText = true;
          yield { type: 'text', text: ev.delta.text };
        }
      }

      const final = await stream.finalMessage();
      model = final.model ?? model;
      usage = addUsage(usage, {
        inputTokens: final.usage.input_tokens ?? 0,
        outputTokens: final.usage.output_tokens ?? 0,
        cacheReadTokens: final.usage.cache_read_input_tokens ?? 0,
        cacheWriteTokens: final.usage.cache_creation_input_tokens ?? 0,
      });

      if (final.stop_reason !== 'tool_use' || tools.length === 0) {
        const stopReason: StopReason =
          final.stop_reason === 'refusal' ? 'refusal' : final.stop_reason === 'max_tokens' ? 'max_tokens' : 'end';
        yield { type: 'done', stopReason, model, usage };
        return;
      }

      // 생각 블록을 포함한 응답 전체를 그대로 돌려줘야 이어서 답할 수 있다.
      messages.push({ role: 'assistant', content: final.content as never });
      const results: BetaToolResultBlockParam[] = [];
      for (const block of final.content) {
        if (block.type !== 'tool_use') continue;
        const tool = tools.find((t) => t.name === block.name);
        const out = tool
          ? await tool.run(block.input).catch(() => ({ result: '도구 실행 중 오류가 났다.', isError: true as const, action: undefined }))
          : { result: `알 수 없는 도구: ${block.name}`, isError: true as const, action: undefined };
        if (out.action) yield { type: 'action', action: out.action };
        results.push({ type: 'tool_result', tool_use_id: block.id, content: out.result, ...(out.isError ? { is_error: true } : {}) });
      }
      messages.push({ role: 'user', content: results });
    }

    // 반복 상한에 도달: 지금까지의 결과로 끝낸다.
    yield { type: 'done', stopReason: 'end', model, usage };
  }
}
