import type { ChatRequest, ModelSpec, Provider, ProviderName, StreamEvent, Tier, ToolDef } from './types.js';

/**
 * 작업 난이도 추정. 추가 AI 호출 없이(비용 0) 메시지 길이와 표현으로 판단한다.
 * 틀려도 치명적이지 않게: 애매하면 standard.
 */
const HEAVY_HINTS = [
  '분석', '비교해', '계획 세워', '계획을 세워', '전략', '보고서', '기획서', '단계별', '검토해', '논리적으로',
  '장단점', '코드', '설계',
];
const LIGHT_HINTS = ['안녕', '고마워', '감사', '좋아', '응', '네', 'ㅎㅎ', 'ㅋㅋ', '잘자', '굿모닝'];
/** 실제 작업(도구)이 필요한 요청은 가벼운 모델로 보내지 않는다. */
const ACTION_HINTS = ['전화', '문자', '메시지', '일정', '알림', '알려줘', '약속', '캘린더', '예약'];

export function estimateTier(message: string): Tier {
  const text = message.trim();
  if (text.length > 1200 || HEAVY_HINTS.some((h) => text.includes(h))) return 'heavy';
  if (text.length <= 20 && LIGHT_HINTS.some((h) => text.includes(h)) && !ACTION_HINTS.some((h) => text.includes(h))) {
    return 'light';
  }
  return 'standard';
}

const ORDER: Tier[] = ['light', 'standard', 'heavy'];

/** 사용 한도(plans.allowed_tiers)가 허용하는 가장 높은 단계로 낮춘다. */
export function clampTier(tier: Tier, allowed: readonly string[]): Tier {
  for (let i = ORDER.indexOf(tier); i >= 0; i--) {
    const t = ORDER[i]!;
    if (allowed.includes(t)) return t;
  }
  return 'light';
}

export type RouteTable = Record<Tier, ModelSpec[]>;

/** 단계별 후보 모델. 앞의 것이 실패하면(첫 글자가 나오기 전) 다음 후보로 넘어간다. */
export function defaultRoutes(openaiModel?: string, geminiModel?: string): RouteTable {
  const gpt = (maxTokens: number): ModelSpec[] =>
    openaiModel ? [{ provider: 'openai', model: openaiModel, maxTokens }] : [];
  // Gemini 는 GEMINI_MODEL 이 없으면 'gemini-auto' — 키로 쓸 수 있는 최신 Flash 를 자동으로 고른다.
  const gemini = (maxTokens: number): ModelSpec[] =>
    geminiModel ? [{ provider: 'gemini', model: geminiModel, maxTokens }] : [];
  return {
    light: [{ provider: 'anthropic', model: 'claude-haiku-5-5', maxTokens: 600, effort: 'low' }, ...gpt(600), ...gemini(600)],
    standard: [{ provider: 'anthropic', model: 'claude-sonnet-5-5', maxTokens: 1500, effort: 'low' }, ...gpt(1500), ...gemini(1500)],
    heavy: [{ provider: 'anthropic', model: 'claude-opus-5-5', maxTokens: 4000, effort: 'medium' }, ...gpt(4000), ...gemini(4000)],
  };
}

export class NoProviderError extends Error {}

/** 어느 회사 모델인지. 서버 키(anthropic/openai/gemini)와 OpenRouter(anthropic/…, openai/…, google/…) 모두 같은 이름으로 묶는다. */
export type Family = 'claude' | 'gpt' | 'gemini' | 'auto';

export function familyOf(spec: Pick<ModelSpec, 'provider' | 'model'>): Family {
  if (spec.provider === 'anthropic' || spec.model.startsWith('anthropic/')) return 'claude';
  if (spec.provider === 'openai' || spec.model.startsWith('openai/')) return 'gpt';
  if (spec.provider === 'gemini' || spec.model.startsWith('google/')) return 'gemini';
  return 'auto';
}

export interface RoutedEvent {
  event: StreamEvent;
  spec: ModelSpec;
}

/**
 * 여러 공급자(Claude, GPT, 이후 추가 모델)를 같은 방식으로 부른다.
 * 첫 글자를 보내기 전에 실패하면 다음 후보로 넘어가고, 글자를 보낸 뒤 실패하면 그대로 오류를 낸다
 * (사용자 화면에 두 답변이 섞이지 않도록).
 */
export class AiRouter {
  constructor(
    private readonly providers: Partial<Record<ProviderName, Provider>>,
    private readonly routes: RouteTable,
    private readonly log: (msg: string, err?: unknown) => void = () => {},
  ) {}

  /**
   * 팀원마다 담당 AI 를 먼저 쓰고, 그 AI 를 쓸 수 없으면 다른 AI 로 대신한다(누가 대신했는지는 결과의 spec 으로 알 수 있다).
   * maxTokens 는 결과물 제작처럼 긴 출력이 필요할 때 늘린다.
   */
  prefer(family: Family, opts: { maxTokens?: number } = {}): AiRouter {
    const reorder = (list: ModelSpec[]) =>
      [...list.filter((s) => familyOf(s) === family), ...list.filter((s) => familyOf(s) !== family)].map((s) =>
        opts.maxTokens ? { ...s, maxTokens: Math.max(s.maxTokens, opts.maxTokens) } : s,
      );
    return new AiRouter(
      this.providers,
      { light: reorder(this.routes.light), standard: reorder(this.routes.standard), heavy: reorder(this.routes.heavy) },
      this.log,
    );
  }

  /** 쓸 수 있는 AI 가 없는 이유가 크레딧 부족인지. */
  creditBlocked(): boolean {
    return Object.values(this.providers).some((p) => p?.isCreditBlocked?.() ?? false);
  }

  candidates(tier: Tier): ModelSpec[] {
    return this.routes[tier].filter((s) => {
      const p = this.providers[s.provider];
      return p !== undefined && (p.isAvailable?.() ?? true);
    });
  }

  async *stream(tier: Tier, req: ChatRequest, signal: AbortSignal, tools: ToolDef[] = []): AsyncGenerator<RoutedEvent> {
    const specs = this.candidates(tier);
    if (specs.length === 0) throw new NoProviderError(`사용할 수 있는 AI 공급자가 없습니다 (${tier})`);

    let lastError: unknown;
    for (const spec of specs) {
      const provider = this.providers[spec.provider]!;
      let started = false;
      try {
        for await (const event of provider.stream(spec, req, signal, tools)) {
          started = true;
          yield { event, spec };
        }
        return;
      } catch (err) {
        if (started || signal.aborted) throw err;
        lastError = err;
        this.log(`${spec.provider}/${spec.model} 실패, 다음 후보로 전환`, err);
      }
    }
    throw lastError;
  }
}
