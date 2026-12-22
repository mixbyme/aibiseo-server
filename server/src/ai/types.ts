import type { AssistantAction } from './tools.js';

export type Tier = 'light' | 'standard' | 'heavy';
export const TIERS: readonly Tier[] = ['light', 'standard', 'heavy'];

export type ProviderName = 'anthropic' | 'openai' | 'gemini' | 'openrouter';

export interface ModelSpec {
  provider: ProviderName;
  model: string;
  maxTokens: number;
  effort?: 'low' | 'medium' | 'high';
}

export interface ChatTurn {
  role: 'user' | 'assistant';
  content: string;
}

/** 이번 사용자 메시지에 붙인 사진·파일(저장하지 않고 이번 답변에만 쓴다) */
export interface Attachment {
  mime: string;
  name: string;
  /** base64 */
  data: string;
}

export interface ChatRequest {
  system: string;
  messages: ChatTurn[];
  /** 마지막 사용자 메시지에 붙은 사진·파일 */
  attachments?: Attachment[];
  /** 짧은 판단(분류·인사 답 등): 빠른 모델·짧은 생각을 먼저 쓴다. */
  fast?: boolean;
}

/** AI 가 부를 수 있는 도구. run 은 서버에서 실행되고, 결과 문자열은 AI 에게 돌려준다. */
export interface ToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** reply: 카드만 띄우면 끝나는 도구가 주는 마무리 말. 있으면 AI 를 한 번 더 부르지 않고 이 말로 끝낸다(응답이 빨라진다). */
  run(input: unknown): Promise<{ result: string; action?: AssistantAction; isError?: boolean; reply?: string }>;
}

/** 입력 토큰은 캐시를 뺀 순수 입력만 센다(공급자마다 기준이 달라 여기서 맞춘다). */
export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export const ZERO_USAGE: Usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };

export function addUsage(a: Usage, b: Usage): Usage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
  };
}

export type StopReason = 'end' | 'max_tokens' | 'refusal';

export type StreamEvent =
  | { type: 'text'; text: string }
  | { type: 'action'; action: AssistantAction }
  | { type: 'done'; usage: Usage; stopReason: StopReason; model: string; /** 공급자가 직접 알려 준 실제 비용(USD). 있으면 단가표 추정 대신 쓴다. */ costUsd?: number };

export interface Provider {
  readonly name: ProviderName;
  /** 도구를 지원하지 않는 공급자는 tools 를 무시하고 글로만 답한다. */
  stream(spec: ModelSpec, req: ChatRequest, signal: AbortSignal, tools?: ToolDef[]): AsyncIterable<StreamEvent>;
  /** 지금 쓸 수 있는지 (키·로그인이 나중에 생길 수 있는 공급자만 구현). 없으면 항상 사용 가능. */
  isAvailable?(): boolean;
  /** 크레딧 부족으로 잠시 쉬는 중인지(안내 문구용). */
  isCreditBlocked?(): boolean;
}

export type { AssistantAction };
