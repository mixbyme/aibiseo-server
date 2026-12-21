import { createHash, randomBytes } from 'node:crypto';
import type { Db } from '../db.js';
import type { PriceBook } from '../ai/pricing.js';
import { ZERO_USAGE, type Usage } from '../ai/types.js';
import * as repo from '../repo.js';
import { planStatus, recordUsage } from '../usage.js';
import type { CallBrain, CallContext, CallTurn, Outcome } from './brain.js';
import { displayKoreanNumber, normalizeKoreanNumber } from './phone.js';
import { RelaySession, type SessionStore } from './session.js';
import { xmlEscape, type Telephony } from './twilio.js';

export interface CallServiceOptions {
  db: Db;
  telephony?: Telephony;
  brainFactory?: () => CallBrain;
  /** Twilio 가 접속할 이 서버의 공개 https 주소(예: https://xxxx.trycloudflare.com) */
  publicBaseUrl?: string;
  prices: PriceBook;
  estUsdPerMinute?: number;
  timeLimitSec?: number;
  ringTimeoutSec?: number;
  now?: () => Date;
  log?: (m: string, e?: unknown) => void;
}

export class CallError extends Error {
  constructor(readonly status: 400 | 404 | 409 | 429 | 502 | 503, readonly code: string, message: string) {
    super(message);
  }
}

export interface StartCallInput {
  to: string;
  targetName: string;
  goal: string;
  callerName?: string;
  conversationId?: string;
}

export interface CallView {
  id: string;
  conversationId: string | null;
  to: string;
  targetName: string;
  goal: string;
  status: string;
  transcript: CallTurn[];
  summary: string | null;
  outcome: Outcome | null;
  durationSec: number | null;
  createdAt: string;
}

const ACTIVE = ['queued', 'dialing', 'ringing', 'in_progress'];
const TERMINAL: Record<string, string> = {
  completed: 'completed',
  busy: 'busy',
  'no-answer': 'no_answer',
  failed: 'failed',
  canceled: 'canceled',
};
const NO_CONNECT_SUMMARY: Record<string, string> = {
  busy: '상대가 통화 중이라 연결되지 않았어요.',
  no_answer: '상대가 전화를 받지 않았어요.',
  failed: '전화를 연결하지 못했어요. 번호를 확인해 주세요.',
  canceled: '전화를 취소했어요.',
};

const hash = (s: string) => createHash('sha256').update(s).digest('hex');

export function greetingFor(callerName?: string | null): string {
  const who = callerName?.trim() ? `${callerName.trim()} 고객님` : '고객님';
  return `안녕하세요, ${who}을 대신해 전화드린 AI 비서입니다. 잠시 통화 괜찮으실까요?`;
}

type Row = {
  id: string;
  user_id: string;
  conversation_id: string | null;
  to_number: string;
  target_name: string;
  goal: string;
  caller_name: string | null;
  status: string;
  provider_call_id: string | null;
  relay_token_hash: string;
  transcript: CallTurn[];
  summary: string | null;
  outcome: Outcome | null;
  duration_sec: number | null;
  created_at: string;
};

/**
 * AI 대리 통화. 사용자가 앱에서 확인 버튼을 누르면(POST /v1/calls) 서버가 Twilio 로 전화를 걸고,
 * 상대가 받으면 ConversationRelay(한국어 음성 인식·합성) ↔ Claude 로 대화한다.
 */
export class CallService {
  private readonly log: (m: string, e?: unknown) => void;
  private readonly now: () => Date;

  constructor(private readonly o: CallServiceOptions) {
    this.log = o.log ?? ((m, e) => console.warn(m, e ?? ''));
    this.now = o.now ?? (() => new Date());
  }

  /** 무엇이 빠져서 못 쓰는지 사람이 읽을 수 있게. 키 값은 보여 주지 않는다. */
  missing(): string[] {
    const m: string[] = [];
    if (!this.o.telephony) m.push('TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN / TWILIO_FROM_NUMBER');
    else if (this.o.telephony.ready && !this.o.telephony.ready()) m.push(this.o.telephony.notReadyReason?.() ?? '전화 연결 준비 안 됨');
    if (!this.o.brainFactory) m.push('AI 키 (GEMINI_API_KEY 등)');
    if (!this.o.publicBaseUrl) m.push('PUBLIC_BASE_URL (https 공개 주소)');
    return m;
  }

  get available(): boolean {
    return this.missing().length === 0;
  }

  async start(userId: string, input: StartCallInput): Promise<CallView> {
    if (!this.available) {
      const why = this.o.telephony?.ready && !this.o.telephony.ready() ? `${this.o.telephony.notReadyReason?.()}. Mac 에서 AI 전화 도우미를 켜 주세요.` : '서버에 전화 연결이 설정되지 않았어요.';
      throw new CallError(503, 'ai_call_not_configured', `지금은 AI 대신 전화를 걸 수 없어요: ${why}`);
    }
    const phone = normalizeKoreanNumber(input.to);
    if (!phone.ok) throw new CallError(400, 'bad_number', phone.reason);

    const status = await planStatus(this.o.db, userId);
    if (status.todayAiCalls >= status.dailyAiCallLimit) {
      throw new CallError(429, 'daily_call_limit', `AI 대신 전화는 하루 ${status.dailyAiCallLimit}번까지 쓸 수 있어요.`);
    }
    if (status.monthCostUsd >= status.monthlyCostLimitUsd) {
      throw new CallError(429, 'monthly_limit', '이번 달 사용 한도를 모두 썼어요.');
    }

    const token = randomBytes(24).toString('base64url');
    const created = await this.o.db.asService(async (q) => {
      const active = await q(
        `select 1 from public.phone_calls where user_id = $1 and status = any($2) and created_at > now() - interval '15 minutes'`,
        [userId, ACTIVE],
      );
      if (active.length) return null;
      let conversationId = input.conversationId ?? null;
      if (conversationId) {
        const own = await q('select 1 from public.conversations where id = $1 and user_id = $2', [conversationId, userId]);
        if (!own.length) conversationId = null;
      }
      const rows = await q<Row>(
        `insert into public.phone_calls (user_id, conversation_id, to_number, target_name, goal, caller_name, relay_token_hash)
         values ($1, $2, $3, $4, $5, $6, $7) returning *`,
        [userId, conversationId, phone.e164, input.targetName.trim(), input.goal.trim(), input.callerName?.trim() || null, hash(token)],
      );
      return rows[0]!;
    });
    if (!created) throw new CallError(409, 'call_in_progress', '이미 진행 중인 AI 통화가 있어요. 끝난 뒤에 다시 시도해 주세요.');

    const base = this.o.publicBaseUrl!.replace(/\/$/, '');
    const wsBase = base.replace(/^http/, 'ws');
    const twiml =
      `<Response><Connect action="${xmlEscape(`${base}/twilio/calls/${created.id}/connect-done`)}">` +
      `<ConversationRelay url="${xmlEscape(`${wsBase}/twilio/relay/${created.id}/${token}`)}" language="ko-KR" ` +
      `welcomeGreeting="${xmlEscape(greetingFor(created.caller_name))}" dtmfDetection="true" />` +
      `</Connect></Response>`;

    try {
      const { sid } = await this.o.telephony!.createCall({
        to: phone.e164,
        twiml,
        statusCallback: `${base}/twilio/calls/${created.id}/status`,
        timeLimitSec: this.o.timeLimitSec ?? 300,
        ringTimeoutSec: this.o.ringTimeoutSec ?? 30,
      });
      await this.o.db.asService((q) =>
        q(`update public.phone_calls set provider_call_id = $2, status = 'dialing', updated_at = now() where id = $1`, [created.id, sid]),
      );
    } catch (e) {
      this.log('Twilio 전화 걸기 실패', e);
      await this.o.db.asService((q) =>
        q(`update public.phone_calls set status = 'failed', summary = $2, outcome = 'failed', updated_at = now() where id = $1`, [
          created.id,
          '전화 연결 서비스에서 전화를 걸지 못했어요.',
        ]),
      );
      throw new CallError(502, 'call_failed', `전화를 걸지 못했어요: ${e instanceof Error ? e.message : '알 수 없는 오류'}`);
    }
    return (await this.get(userId, created.id))!;
  }

  async get(userId: string, id: string): Promise<CallView | null> {
    const rows = await this.o.db.asUser(userId, (q) =>
      q<Row>(
        `select id, conversation_id, to_number, target_name, goal, status, transcript, summary, outcome, duration_sec, created_at
           from public.phone_calls where id = $1`,
        [id],
      ),
    );
    return rows[0] ? view(rows[0]) : null;
  }

  async list(userId: string): Promise<CallView[]> {
    const rows = await this.o.db.asUser(userId, (q) =>
      q<Row>(
        `select id, conversation_id, to_number, target_name, goal, status, transcript, summary, outcome, duration_sec, created_at
           from public.phone_calls order by created_at desc limit 20`,
      ),
    );
    return rows.map(view);
  }

  async hangup(userId: string, id: string): Promise<boolean> {
    const rows = await this.o.db.asService((q) =>
      q<Row>(`select * from public.phone_calls where id = $1 and user_id = $2`, [id, userId]),
    );
    const r = rows[0];
    if (!r) return false;
    if (!ACTIVE.includes(r.status)) return true;
    if (r.provider_call_id && this.o.telephony) {
      await this.o.telephony.hangup(r.provider_call_id).catch((e) => this.log('전화 끊기 실패', e));
    } else {
      await this.finalize(r.id, 'canceled', null);
    }
    return true;
  }

  /** Twilio 가 서명한 웹훅 주소(공개 주소 + 경로) */
  publicUrl(path: string): string {
    return `${(this.o.publicBaseUrl ?? '').replace(/\/$/, '')}${path}`;
  }

  verifyWebhook(url: string, params: Record<string, string>, signature: string | undefined): boolean {
    return Boolean(this.o.telephony?.validSignature(url, params, signature));
  }

  /** Twilio 상태 알림(StatusCallback) */
  async onStatus(id: string, params: Record<string, string>): Promise<void> {
    const s = params.CallStatus ?? '';
    if (s === 'ringing') {
      await this.o.db.asService((q) =>
        q(`update public.phone_calls set status = 'ringing', updated_at = now() where id = $1 and status in ('queued','dialing')`, [id]),
      );
      return;
    }
    if (s === 'in-progress') {
      await this.o.db.asService((q) =>
        q(`update public.phone_calls set status = 'in_progress', updated_at = now() where id = $1 and status = any($2)`, [id, ACTIVE]),
      );
      return;
    }
    const terminal = TERMINAL[s];
    if (!terminal) return;
    const duration = Number(params.CallDuration ?? params.Duration ?? 0) || 0;
    await this.finalize(id, terminal, duration);
  }

  /** 통화가 끝남: 상태·비용 기록, 요약이 없으면 만들고, 원래 대화에 결과 메시지를 남긴다(한 번만). */
  private async finalize(id: string, status: string, durationSec: number | null): Promise<void> {
    const rows = await this.o.db.asService((q) =>
      q<Row>(
        `update public.phone_calls set status = $2, duration_sec = $3, updated_at = now()
          where id = $1 and status = any($4) returning *`,
        [id, status, durationSec, ACTIVE],
      ),
    );
    const r = rows[0];
    if (!r) return;

    if (durationSec && durationSec > 0) {
      const cost = Math.round((Math.ceil(durationSec / 60) * (this.o.estUsdPerMinute ?? 0.15)) * 1e6) / 1e6;
      await this.o.db.asService((q) => q('update public.phone_calls set cost_usd = $2 where id = $1', [id, cost]));
      await recordUsage(this.o.db, {
        userId: r.user_id, conversationId: r.conversation_id, provider: 'twilio', model: 'voice-call', tier: 'light',
        usage: ZERO_USAGE, costUsd: cost, latencyMs: durationSec * 1000, status: 'ok',
      }).catch((e) => this.log('통화 요금 기록 실패', e));
    }

    let summary = r.summary;
    let outcome = r.outcome;
    if (!summary) {
      const heard = r.transcript.some((t) => t.who === 'them');
      if (status !== 'completed' || !heard) {
        summary = NO_CONNECT_SUMMARY[status] ?? '상대와 대화가 이뤄지지 않았어요.';
        outcome = 'failed';
      } else if (this.o.brainFactory) {
        const brain = this.o.brainFactory();
        const res = await brain
          .summarize(ctxOf(r, this.now()), r.transcript)
          .catch(() => ({ summary: '통화가 끝났어요. 통화 기록을 확인해 주세요.', outcome: 'partial' as const }));
        summary = res.summary;
        outcome = res.outcome;
        await this.recordBrain(r, brain.usage(), brain.model);
      }
      await this.o.db.asService((q) => q('update public.phone_calls set summary = $2, outcome = $3 where id = $1', [id, summary, outcome]));
    }

    if (r.conversation_id && summary) {
      const ok = status === 'completed' && outcome !== 'failed';
      const text = ok ? `📞 ${r.target_name}에 전화해 봤어요.\n${summary}` : `📞 ${r.target_name}에 전화했지만 ${summary}`;
      await this.o.db
        .asUser(r.user_id, async (q) => {
          if (!(await repo.conversationExists(q, r.conversation_id!))) return;
          await repo.addMessage(q, r.conversation_id!, 'assistant', text, 'ai-call');
          await repo.touchConversation(q, r.conversation_id!);
        })
        .catch((e) => this.log('통화 결과를 대화에 남기지 못함', e));
    }
  }

  private async recordBrain(r: Pick<Row, 'user_id' | 'conversation_id'>, usage: Usage, model: string) {
    if (usage.inputTokens + usage.outputTokens === 0) return;
    await recordUsage(this.o.db, {
      userId: r.user_id, conversationId: r.conversation_id,
      provider: model.startsWith('claude') ? 'anthropic' : model.startsWith('gemini') ? 'gemini' : 'openrouter', model, tier: 'light',
      usage, costUsd: this.o.prices.cost(usage, model), latencyMs: 0, status: 'ok',
    }).catch((e) => this.log('통화 AI 비용 기록 실패', e));
  }

  /** Twilio 가 ConversationRelay WebSocket 으로 접속할 때. 토큰이 맞고 통화가 진행 중일 때만 연다(한 번만). */
  async openRelay(id: string, token: string, send: (m: Record<string, unknown>) => void): Promise<RelaySession | null> {
    if (!this.o.brainFactory) return null;
    const rows = await this.o.db.asService((q) =>
      q<Row>(
        `update public.phone_calls set relay_token_hash = 'used:' || relay_token_hash, updated_at = now()
          where id = $1 and relay_token_hash = $2 and status = any($3) returning *`,
        [id, hash(token), ACTIVE],
      ),
    );
    const r = rows[0];
    if (!r) return null;
    const db = this.o.db;
    const brain = this.o.brainFactory();
    const store: SessionStore = {
      append: (turns) =>
        db.asService((q) => q(`update public.phone_calls set transcript = transcript || $2::jsonb, updated_at = now() where id = $1`, [id, JSON.stringify(turns)])).then(() => {}),
      replaceLastAi: (text) =>
        db
          .asService((q) =>
            q(
              `update public.phone_calls
                  set transcript = jsonb_set(transcript, array[(jsonb_array_length(transcript) - 1)::text, 'text'], to_jsonb($2::text))
                where id = $1 and jsonb_array_length(transcript) > 0 and transcript -> -1 ->> 'who' = 'ai'`,
              [id, text],
            ),
          )
          .then(() => {}),
      setInProgress: (sid) =>
        db
          .asService((q) =>
            q(
              `update public.phone_calls set status = 'in_progress', provider_call_id = coalesce(provider_call_id, $2), updated_at = now()
                where id = $1 and status = any($3)`,
              [id, sid ?? null, ACTIVE],
            ),
          )
          .then(() => {}),
      setResult: (summary, outcome) =>
        db.asService((q) => q('update public.phone_calls set summary = $2, outcome = $3, updated_at = now() where id = $1', [id, summary, outcome])).then(() => {}),
      closed: (usage, model) => this.recordBrain(r, usage, model),
    };
    return new RelaySession({ ctx: ctxOf(r, this.now()), greeting: greetingFor(r.caller_name), brain, store, send, log: this.log, now: this.now });
  }
}

function ctxOf(r: Pick<Row, 'target_name' | 'goal' | 'caller_name'>, now: Date): CallContext {
  return { targetName: r.target_name, goal: r.goal, callerName: r.caller_name, now };
}

function view(r: Row): CallView {
  return {
    id: r.id,
    conversationId: r.conversation_id,
    to: displayKoreanNumber(r.to_number),
    targetName: r.target_name,
    goal: r.goal,
    status: r.status,
    transcript: r.transcript ?? [],
    summary: r.summary,
    outcome: r.outcome,
    durationSec: r.duration_sec,
    createdAt: new Date(r.created_at).toISOString(),
  };
}
