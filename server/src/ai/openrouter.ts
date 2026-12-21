import OpenAI from 'openai';
import type { RouteTable } from './router.js';
import { addUsage, ZERO_USAGE, type ChatRequest, type ModelSpec, type Provider, type StopReason, type StreamEvent, type ToolDef, type Usage } from './types.js';

/**
 * OpenRouter (OpenAI 호환 API). 사용자가 "AI 계정 연결"로 받은 본인 키로만 쓴다 → 요금은 그 사용자 크레딧에서 나간다.
 * Claude·GPT·Gemini 를 계정 하나로 부를 수 있다.
 */
const BASE_URL = 'https://openrouter.ai/api/v1';
const MAX_TOOL_STEPS = 4;
export const OPENROUTER_AUTO = 'openrouter/auto';

export class OpenRouterProvider implements Provider {
  readonly name = 'openrouter' as const;
  private readonly client: OpenAI;

  constructor(apiKey: string, fetchImpl?: typeof fetch) {
    this.client = new OpenAI({
      apiKey,
      baseURL: BASE_URL,
      maxRetries: 1,
      defaultHeaders: { 'X-OpenRouter-Title': 'AIBiseo', 'X-Title': 'AIBiseo' },
      ...(fetchImpl ? { fetch: fetchImpl } : {}),
    });
  }

  async *stream(spec: ModelSpec, req: ChatRequest, signal: AbortSignal, tools: ToolDef[] = []): AsyncIterable<StreamEvent> {
    const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [
      { role: 'system', content: req.system },
      ...req.messages.map((m) => ({ role: m.role, content: m.content })),
    ];
    let usage: Usage = ZERO_USAGE;
    let cost = 0;
    let model = spec.model;
    let wroteText = false;

    for (let step = 0; step < MAX_TOOL_STEPS; step++) {
      const stream = await this.client.chat.completions.create(
        {
          model: spec.model,
          messages,
          max_tokens: spec.maxTokens,
          stream: true,
          ...(tools.length
            ? { tools: tools.map((t) => ({ type: 'function' as const, function: { name: t.name, description: t.description, parameters: t.inputSchema } })) }
            : {}),
        },
        { signal },
      );

      let stepText = false;
      let finish = '';
      const calls = new Map<number, { id: string; name: string; args: string }>();
      for await (const chunk of stream) {
        if (chunk.model) model = chunk.model;
        const choice = chunk.choices[0];
        const delta = choice?.delta;
        if (delta?.content) {
          if (!stepText && wroteText) yield { type: 'text', text: '\n\n' };
          stepText = true;
          wroteText = true;
          yield { type: 'text', text: delta.content };
        }
        for (const tc of delta?.tool_calls ?? []) {
          const cur = calls.get(tc.index) ?? { id: '', name: '', args: '' };
          if (tc.id) cur.id = tc.id;
          if (tc.function?.name) cur.name += tc.function.name;
          if (tc.function?.arguments) cur.args += tc.function.arguments;
          calls.set(tc.index, cur);
        }
        if (choice?.finish_reason) finish = choice.finish_reason;
        const u = chunk.usage as (OpenAI.CompletionUsage & { cost?: number }) | undefined | null;
        if (u) {
          const cached = u.prompt_tokens_details?.cached_tokens ?? 0;
          usage = addUsage(usage, {
            inputTokens: Math.max(0, u.prompt_tokens - cached),
            outputTokens: u.completion_tokens,
            cacheReadTokens: cached,
            cacheWriteTokens: 0,
          });
          if (typeof u.cost === 'number') cost += u.cost;
        }
      }

      if (calls.size === 0 || tools.length === 0) {
        const stopReason: StopReason = finish === 'length' ? 'max_tokens' : finish === 'content_filter' ? 'refusal' : 'end';
        yield { type: 'done', stopReason, model, usage, costUsd: cost };
        return;
      }

      const list = [...calls.values()];
      messages.push({
        role: 'assistant',
        content: null,
        tool_calls: list.map((c) => ({ id: c.id, type: 'function' as const, function: { name: c.name, arguments: c.args || '{}' } })),
      });
      for (const c of list) {
        const tool = tools.find((t) => t.name === c.name);
        let input: unknown = {};
        try {
          input = JSON.parse(c.args || '{}');
        } catch {
          input = null;
        }
        const out =
          tool && input !== null
            ? await tool.run(input).catch(() => ({ result: '도구 실행 중 오류가 났다.', isError: true as const, action: undefined }))
            : { result: input === null ? '도구 입력이 올바른 JSON 이 아니다.' : `알 수 없는 도구: ${c.name}`, isError: true as const, action: undefined };
        if (out.action) yield { type: 'action', action: out.action };
        messages.push({ role: 'tool', tool_call_id: c.id, content: out.isError ? `오류: ${out.result}` : out.result });
      }
    }
    yield { type: 'done', stopReason: 'end', model, usage, costUsd: cost };
  }
}

// ── 모델 목록: OpenRouter 의 공개 모델 목록에서 회사별 최신 모델을 고른다 ──

const versionOf = (id: string) => (id.match(/\d+(?:\.\d+)?/g) ?? []).flatMap((n) => n.split('.').map(Number));
function newer(a: string, b: string): number {
  const va = versionOf(a);
  const vb = versionOf(b);
  for (let i = 0; i < Math.max(va.length, vb.length); i++) {
    const d = (vb[i] ?? -1) - (va[i] ?? -1);
    if (d !== 0) return d;
  }
  return 0;
}

/** 조건에 맞는 모델 중 가장 새 버전. 변형(:free, :thinking 등)·미리보기는 뺀다. */
export function latest(ids: string[], prefix: string, must: RegExp, exclude: RegExp = /(preview|exp|:|audio|image|search|realtime|vision|instruct|codex|deep-research)/): string | null {
  const c = ids.filter((id) => id.startsWith(prefix) && must.test(id) && !exclude.test(id)).sort(newer);
  return c[0] ?? null;
}

export interface CatalogModel {
  id: string;
  /** OpenRouter 에 올라온 시각(유닉스 초). 이름에 버전이 없는 모델은 이걸로 최신을 고른다. */
  created?: number;
}

const VARIANT_WORDS = new Set(['preview', 'exp', 'image', 'audio', 'search', 'realtime', 'vision', 'instruct', 'codex', 'deep', 'research', 'customtools', 'pro', 'lite', 'mini', 'nano', 'oss', 'chat', 'turbo']);
/** ':batch' 같은 변형, 또는 이름 조각(- 로 나눈 단어) 중에 변형 단어가 있으면 일반 모델이 아니다. */
const isVariant = (name: string) => name.includes(':') || name.split(/[-_/]/).some((w) => VARIANT_WORDS.has(w));

/** 이름 규칙이 바뀌어도(예: gpt-6.3-astra, gemini-4-neon) 그 회사의 가장 최근 일반 모델을 고른다. */
export function newestBy(models: CatalogModel[], prefix: string, must: RegExp = /./): string | null {
  const c = models.filter((m) => m.id.startsWith(prefix) && must.test(m.id) && !isVariant(m.id.slice(prefix.length)));
  c.sort((a, b) => (b.created ?? 0) - (a.created ?? 0) || newer(a.id, b.id));
  return c[0]?.id ?? null;
}

export function openRouterRoutes(input: (string | CatalogModel)[]): RouteTable {
  const models = input.map((m) => (typeof m === 'string' ? { id: m } : m));
  const ids = models.map((m) => m.id);
  const spec = (model: string | null, maxTokens: number): ModelSpec[] => (model ? [{ provider: 'openrouter', model, maxTokens }] : []);
  // Claude 는 haiku/sonnet/opus 이름이 안정적이라 이름+버전으로 고른다.
  const haiku = latest(ids, 'anthropic/', /haiku/);
  const sonnet = latest(ids, 'anthropic/', /sonnet/);
  const opus = latest(ids, 'anthropic/', /opus/);
  const flash = latest(ids, 'google/', /^google\/gemini-[\d.]+-flash$/);
  const gpt = newestBy(models, 'openai/', /^openai\/gpt-/);
  const gemini = newestBy(models, 'google/', /^google\/gemini-/);
  const uniq = (list: ModelSpec[]) => list.filter((s, i) => list.findIndex((x) => x.model === s.model) === i);
  const auto = (maxTokens: number): ModelSpec[] => [{ provider: 'openrouter', model: OPENROUTER_AUTO, maxTokens }];
  return {
    light: uniq([...spec(haiku, 600), ...spec(flash, 600), ...auto(600)]),
    standard: uniq([...spec(sonnet, 1500), ...spec(gpt, 1500), ...spec(gemini ?? flash, 1500), ...auto(1500)]),
    heavy: uniq([...spec(opus, 4000), ...spec(gpt, 4000), ...spec(gemini, 4000), ...auto(4000)]),
  };
}

/** 공개 모델 목록(키 불필요)을 6시간마다 새로 받는다. 실패하면 openrouter/auto 만 쓴다. */
export class OpenRouterCatalog {
  private cache: { at: number; routes: RouteTable } | null = null;
  constructor(private readonly fetchImpl: typeof fetch = fetch) {}

  async routes(): Promise<RouteTable> {
    if (this.cache && Date.now() - this.cache.at < 6 * 3600_000) return this.cache.routes;
    try {
      const res = await this.fetchImpl(`${BASE_URL}/models`);
      if (!res.ok) throw new Error(String(res.status));
      const body = (await res.json()) as { data?: CatalogModel[] };
      const routes = openRouterRoutes((body.data ?? []).map((m) => ({ id: m.id, created: m.created })));
      this.cache = { at: Date.now(), routes };
      return routes;
    } catch {
      return openRouterRoutes([]);
    }
  }
}
