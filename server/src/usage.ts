import type { Db } from './db.js';
import type { Tier, Usage } from './ai/types.js';

export interface PlanStatus {
  dailyAiCallLimit: number;
  todayAiCalls: number;
  planId: string;
  planName: string;
  allowedTiers: string[];
  monthlyCostLimitUsd: number;
  dailyRequestLimit: number;
  monthCostUsd: number;
  todayRequests: number;
}

/**
 * 테스트 모드(서버 .env 의 UNLIMITED_TESTING=1): 사용자 사용 한도를 끈다.
 * 운영자가 직접 테스트할 때만 켠다. 실제 비용은 AI 회사 쪽 결제 설정(무료 등급·선불 크레딧)이 막는다.
 */
export const testMode = { unlimited: false };
const UNLIMITED = 1_000_000;

// 한국 사용자 기준: 한 달·하루의 경계를 한국 시간으로 자른다.
const MONTH_START = "date_trunc('month', now() at time zone 'Asia/Seoul') at time zone 'Asia/Seoul'";
const DAY_START = "date_trunc('day', now() at time zone 'Asia/Seoul') at time zone 'Asia/Seoul'";

export async function planStatus(db: Db, userId: string): Promise<PlanStatus> {
  return db.asService(async (q) => {
    // 가입 트리거가 실패했던 사용자도 기본 사용 한도로 시작하게 한다.
    await q('insert into public.profiles (id) values ($1) on conflict (id) do nothing', [userId]);
    const rows = await q<{
      plan_id: string;
      name: string;
      allowed_tiers: string[];
      monthly_cost_limit_usd: string;
      daily_request_limit: number;
      daily_ai_call_limit: number;
      today_ai_calls: string;
      month_cost: string | null;
      today_requests: string;
    }>(
      `select p.plan_id, pl.name, pl.allowed_tiers, pl.monthly_cost_limit_usd, pl.daily_request_limit, pl.daily_ai_call_limit,
              (select count(*) from public.phone_calls c
                where c.user_id = p.id and c.created_at >= ${DAY_START}
                  and c.provider_call_id is not null) as today_ai_calls,
              (select coalesce(sum(cost_usd), 0) from public.usage_events u
                where u.user_id = p.id and u.created_at >= ${MONTH_START}) as month_cost,
              (select count(*) from public.usage_events u
                where u.user_id = p.id and u.created_at >= ${DAY_START}
                  and u.status <> 'error' and u.provider not in ('twilio', 'openrouter')) as today_requests
         from public.profiles p join public.plans pl on pl.id = p.plan_id
        where p.id = $1`,
      [userId],
    );
    const r = rows[0];
    if (!r) throw new Error('프로필을 찾을 수 없습니다');
    if (testMode.unlimited) {
      r.daily_request_limit = UNLIMITED;
      r.monthly_cost_limit_usd = String(UNLIMITED);
      r.daily_ai_call_limit = UNLIMITED;
      r.allowed_tiers = ['light', 'standard', 'heavy'];
    }
    return {
      planId: r.plan_id,
      planName: r.name,
      allowedTiers: r.allowed_tiers,
      monthlyCostLimitUsd: Number(r.monthly_cost_limit_usd),
      dailyRequestLimit: r.daily_request_limit,
      monthCostUsd: Number(r.month_cost ?? 0),
      todayRequests: Number(r.today_requests),
      dailyAiCallLimit: r.daily_ai_call_limit,
      todayAiCalls: Number(r.today_ai_calls),
    };
  });
}

export type QuotaResult = { ok: true } | { ok: false; code: 'daily_limit' | 'monthly_limit'; message: string };

export function checkQuota(s: PlanStatus): QuotaResult {
  if (s.todayRequests >= s.dailyRequestLimit) {
    return { ok: false, code: 'daily_limit', message: `오늘 사용 한도(${s.dailyRequestLimit}회)를 모두 썼어요. 내일 다시 이용해 주세요.` };
  }
  if (s.monthCostUsd >= s.monthlyCostLimitUsd) {
    return { ok: false, code: 'monthly_limit', message: '이번 달 사용 한도를 모두 썼어요.' };
  }
  return { ok: true };
}

export interface UsageRecord {
  userId: string;
  conversationId: string | null;
  provider: string;
  model: string;
  tier: Tier;
  usage: Usage;
  costUsd: number | null;
  latencyMs: number;
  status: 'ok' | 'error' | 'refused' | 'cancelled';
}

export async function recordUsage(db: Db, r: UsageRecord): Promise<void> {
  await db.asService((q) =>
    q(
      `insert into public.usage_events
         (user_id, conversation_id, provider, model, tier, input_tokens, output_tokens,
          cache_read_tokens, cache_write_tokens, cost_usd, latency_ms, status)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [
        r.userId, r.conversationId, r.provider, r.model, r.tier,
        r.usage.inputTokens, r.usage.outputTokens, r.usage.cacheReadTokens, r.usage.cacheWriteTokens,
        r.costUsd, r.latencyMs, r.status,
      ],
    ),
  );
}
