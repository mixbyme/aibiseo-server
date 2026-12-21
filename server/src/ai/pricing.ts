import type { Usage } from './types.js';

/** 100만 토큰당 USD. */
export interface Price {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/**
 * Anthropic 공식 단가(2026-11 기준 표). 캐시 쓰기는 5분 캐시 기준 입력 단가의 1.25배.
 * Haiku 5.5 의 캐시 읽기 단가는 확인하지 못해 입력 단가로 잡았다(원가를 높게 잡는 쪽).
 * 대체 모델(Sonnet 5, Opus 5, Opus 4.8)의 캐시 읽기는 입력 단가의 0.1배 규칙으로 잡았다.
 * Haiku 5.5 는 입력이 10만 토큰을 넘으면 단가가 오르지만, 서버가 그보다 훨씬 작게 자른다.
 */
const CLAUDE: Record<string, Price> = {
  'claude-haiku-5-5': { input: 0.1, output: 0.5, cacheRead: 0.1, cacheWrite: 0.125 },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  // 서버 측 거절 대체로 실제 답한 모델이 바뀔 수 있다.
  'claude-sonnet-5': { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
  'claude-opus-5': { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  'claude-opus-4-8': { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
};

export class PriceBook {
  private readonly prices = new Map<string, Price>(Object.entries(CLAUDE));

  /** GPT 단가는 공식 가격표를 확인해 환경 변수로 넣는다(코드에 추측값을 두지 않는다). */
  set(model: string, price: Price) {
    this.prices.set(model, price);
  }

  get(model: string): Price | undefined {
    return this.prices.get(model);
  }

  /** 실제 답한 모델의 단가가 없으면 요청한 모델 단가로 추정한다. 둘 다 없으면 null. */
  cost(usage: Usage, model: string, requestedModel?: string): number | null {
    const p = this.get(model) ?? (requestedModel ? this.get(requestedModel) : undefined);
    if (!p) return null;
    const usd =
      (usage.inputTokens * p.input +
        usage.outputTokens * p.output +
        usage.cacheReadTokens * p.cacheRead +
        usage.cacheWriteTokens * p.cacheWrite) /
      1_000_000;
    return Math.round(usd * 1e6) / 1e6;
  }
}
