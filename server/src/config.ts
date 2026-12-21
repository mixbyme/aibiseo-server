import { z } from 'zod';

const optionalNumber = z.preprocess((v) => (v === '' || v === undefined ? undefined : v), z.coerce.number().positive().optional());
const optionalString = z.preprocess((v) => (v === '' ? undefined : v), z.string().optional());

const Env = z
  .object({
    PORT: z.coerce.number().int().default(8787),
    HOST: z.string().default('0.0.0.0'),
    DATABASE_URL: z.string().min(1, 'DATABASE_URL 이 필요합니다'),
    SUPABASE_URL: z.url('SUPABASE_URL 이 필요합니다'),
    SUPABASE_JWT_SECRET: optionalString,
    ANTHROPIC_API_KEY: optionalString,
    OPENAI_API_KEY: optionalString,
    OPENAI_MODEL: optionalString,
    OPENAI_INPUT_USD_PER_MTOK: optionalNumber,
    OPENAI_OUTPUT_USD_PER_MTOK: optionalNumber,
    OPENAI_CACHED_INPUT_USD_PER_MTOK: optionalNumber,
    GEMINI_API_KEY: optionalString,
    GEMINI_MODEL: optionalString,
    GEMINI_INPUT_USD_PER_MTOK: optionalNumber,
    GEMINI_OUTPUT_USD_PER_MTOK: optionalNumber,
  })
  .refine((e) => e.ANTHROPIC_API_KEY || (e.OPENAI_API_KEY && e.OPENAI_MODEL) || e.GEMINI_API_KEY, {
    message: 'ANTHROPIC_API_KEY, (OPENAI_API_KEY + OPENAI_MODEL), GEMINI_API_KEY 중 하나는 있어야 합니다',
  });

export type Config = z.infer<typeof Env>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const r = Env.safeParse(env);
  if (!r.success) {
    // 값 자체는 출력하지 않는다(비밀 키 노출 방지).
    const problems = r.error.issues.map((i) => `- ${i.path.join('.') || '설정'}: ${i.message}`).join('\n');
    throw new Error(`서버 설정 오류\n${problems}`);
  }
  return r.data;
}
