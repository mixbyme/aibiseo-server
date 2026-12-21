import { AnthropicProvider } from './anthropic.js';
import { GEMINI_AUTO, GeminiProvider } from './gemini.js';
import { OpenAIProvider } from './openai.js';
import { PriceBook } from './pricing.js';
import { AiRouter, defaultRoutes } from './router.js';

export interface AiEnv {
  ANTHROPIC_API_KEY?: string;
  /** 로컬 개발: 키가 없으면 `ant auth login` 로그인 정보를 쓴다. 지금 로그인돼 있는지 알려 준다. */
  anthropicSignedIn?: () => boolean;
  OPENAI_API_KEY?: string;
  OPENAI_MODEL?: string;
  OPENAI_INPUT_USD_PER_MTOK?: number;
  OPENAI_OUTPUT_USD_PER_MTOK?: number;
  OPENAI_CACHED_INPUT_USD_PER_MTOK?: number;
  GEMINI_API_KEY?: string;
  /** 비우면 키로 쓸 수 있는 최신 Flash 모델을 자동으로 고른다. */
  GEMINI_MODEL?: string;
  GEMINI_INPUT_USD_PER_MTOK?: number;
  GEMINI_OUTPUT_USD_PER_MTOK?: number;
}

/** 서버 환경 변수의 키로 AI 공급자·라우터·단가표를 만든다. 운영 서버와 로컬 서버가 같이 쓴다. */
export function buildAi(env: AiEnv, warn: (m: string, e?: unknown) => void = (m, e) => console.warn(m, e instanceof Error ? e.message : '')) {
  const prices = new PriceBook();
  const openaiReady = Boolean(env.OPENAI_API_KEY && env.OPENAI_MODEL);
  if (openaiReady && env.OPENAI_INPUT_USD_PER_MTOK && env.OPENAI_OUTPUT_USD_PER_MTOK) {
    prices.set(env.OPENAI_MODEL!, {
      input: env.OPENAI_INPUT_USD_PER_MTOK,
      output: env.OPENAI_OUTPUT_USD_PER_MTOK,
      cacheRead: env.OPENAI_CACHED_INPUT_USD_PER_MTOK ?? env.OPENAI_INPUT_USD_PER_MTOK,
      cacheWrite: 0,
    });
  } else if (openaiReady) {
    warn('경고: OPENAI_*_USD_PER_MTOK 단가가 없어 GPT 사용 비용이 Claude 단가로 추정됩니다.');
  }

  const geminiModel = env.GEMINI_API_KEY ? (env.GEMINI_MODEL ?? GEMINI_AUTO) : undefined;
  if (geminiModel) {
    // 무료 등급은 0. 유료로 쓰면 공식 가격표의 단가를 환경 변수로 넣는다(코드에 추측값을 두지 않는다).
    prices.set(geminiModel, {
      input: env.GEMINI_INPUT_USD_PER_MTOK ?? 0,
      output: env.GEMINI_OUTPUT_USD_PER_MTOK ?? 0,
      cacheRead: env.GEMINI_INPUT_USD_PER_MTOK ?? 0,
      cacheWrite: 0,
    });
  }

  const anthropic = env.ANTHROPIC_API_KEY
    ? new AnthropicProvider(env.ANTHROPIC_API_KEY)
    : env.anthropicSignedIn
      ? new AnthropicProvider(null, undefined, env.anthropicSignedIn)
      : null;
  const router = new AiRouter(
    {
      ...(anthropic ? { anthropic } : {}),
      ...(openaiReady ? { openai: new OpenAIProvider(env.OPENAI_API_KEY!) } : {}),
      ...(geminiModel ? { gemini: new GeminiProvider(env.GEMINI_API_KEY!) } : {}),
    },
    defaultRoutes(openaiReady ? env.OPENAI_MODEL : undefined, geminiModel),
    warn,
  );
  const providers = [
    env.ANTHROPIC_API_KEY ? 'Anthropic(Claude)' : anthropic?.isAvailable() ? 'Anthropic(Claude, ant 로그인)' : null, openaiReady ? `OpenAI(${env.OPENAI_MODEL})` : null,
    geminiModel ? `Google(Gemini${geminiModel === GEMINI_AUTO ? ', 최신 Flash 자동' : ` ${geminiModel}`})` : null].filter(
    (p): p is string => p !== null,
  );
  return { router, prices, providers };
}
