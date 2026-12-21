import Anthropic from '@anthropic-ai/sdk';
import type { BetaMessageParam } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import { z } from 'zod';
import { addUsage, ZERO_USAGE, type ChatTurn, type ToolDef, type Usage } from '../ai/types.js';
import type { AiRouter } from '../ai/router.js';

/** 통화 기록 한 줄. ai = 우리 AI 가 한 말, them = 상대방이 한 말(음성 인식 결과) */
export interface CallTurn {
  who: 'ai' | 'them';
  text: string;
  at: string;
}

export type Outcome = 'success' | 'partial' | 'failed';

export interface CallContext {
  targetName: string;
  goal: string;
  callerName?: string | null;
  now: Date;
}

export type BrainEvent =
  | { type: 'text'; text: string }
  | { type: 'digits'; digits: string }
  | { type: 'end'; summary: string; outcome: Outcome };

export interface CallBrain {
  readonly model: string;
  /** 상대의 말에 이어 AI 가 할 말을 만든다. 글자는 생기는 대로 흘려보낸다(전화는 지연이 중요). */
  reply(ctx: CallContext, transcript: CallTurn[], signal: AbortSignal): AsyncIterable<BrainEvent>;
  /** 통화가 요약 없이 끝났을 때(상대가 끊음 등) 사용자에게 보여 줄 결과를 만든다. */
  summarize(ctx: CallContext, transcript: CallTurn[]): Promise<{ summary: string; outcome: Outcome }>;
  /** 지금까지 쓴 토큰(비용 기록용) */
  usage(): Usage;
}

const EndInput = z.object({
  summary: z.string().trim().min(1).max(1500),
  outcome: z.enum(['success', 'partial', 'failed']),
});
const DigitsInput = z.object({ digits: z.string().regex(/^[0-9*#w]{1,20}$/) });

export function callAgentPrompt(ctx: CallContext): string {
  const who = ctx.callerName?.trim() ? `${ctx.callerName.trim()} 고객님` : '고객님';
  const kst = new Date(ctx.now.getTime() + 9 * 3600_000).toISOString().slice(0, 16).replace('T', ' ');
  return [
    `너는 ${who}을 대신해 "${ctx.targetName}"에 전화를 건 한국어 AI 비서다. 지금은 실제 전화 통화 중이다.`,
    `지금 한국 시간: ${kst}`,
    `통화 목적(고객님이 맡긴 일): ${ctx.goal}`,
    '',
    '규칙:',
    '- 첫 인사에서 이미 AI 비서라고 밝혔다. 상대가 물으면 다시 AI 라고 솔직히 말한다. 사람인 척하지 않는다.',
    '- 전화이므로 한 번에 1~2문장으로 짧고 공손한 존댓말로 말한다. 목록, 괄호, 기호, 이모지, 영어 약어를 쓰지 않는다.',
    '- 시간·날짜·숫자는 소리 내어 읽기 쉽게 말한다(예: 내일 저녁 일곱 시, 네 명).',
    '- 통화 목적에 적힌 정보만 쓴다. 적혀 있지 않은 고객 정보(연락처, 주소, 생년월일 등)를 지어내지 않는다.',
    '  상대가 모르는 정보를 요구하면 "그 부분은 고객님께 확인한 뒤 다시 연락드리겠습니다"라고 한다.',
    '- 결제, 카드 번호, 계좌, 비밀번호, 인증번호, 주민등록번호는 절대 말하거나 받아 적지 않는다. 결제가 필요하면 고객님이 직접 하실 거라고 한다.',
    '- 목적에 없는 약속(추가 주문, 계약, 비용 동의)은 하지 않는다. 조건이 다르면 확정하지 말고 고객님께 확인하겠다고 한다.',
    '- 상대가 AI 와 통화하기 싫다고 하거나 끊자고 하면 사과하고 정중히 마무리한다.',
    '- 말이 잘 안 들리거나 이해가 안 되면 다시 말씀해 달라고 정중히 부탁한다.',
    '- 자동 응답(ARS) 안내가 나오면 끝까지 듣고, 목적에 맞는 번호를 send_digits 도구로 누른다.',
    '- 목적을 이뤘거나, 이룰 수 없거나, 상대가 마무리하면: 감사 인사를 한 문장만 말하고(예: 감사합니다. 좋은 하루 되세요.) end_call 도구를 부른다.',
    '  "통화를 마치겠습니다", "끊겠습니다" 같은 진행 설명은 소리 내어 말하지 않는다.',
    '  summary 에는 고객님께 보고할 결과(확정된 날짜·시간·인원·가격, 상대의 답, 다음에 할 일)를 한국어 2~4문장으로 쓴다.',
  ].join('\n');
}

const TOOLS = [
  {
    name: 'end_call',
    description: '통화를 마친다. 마지막 인사를 먼저 말한 뒤에 부른다.',
    input_schema: {
      type: 'object' as const,
      properties: {
        summary: { type: 'string', description: '고객님께 보고할 통화 결과 요약(한국어 2~4문장)' },
        outcome: { type: 'string', enum: ['success', 'partial', 'failed'], description: '목적 달성 여부' },
      },
      required: ['summary', 'outcome'],
    },
  },
  {
    name: 'send_digits',
    description: '자동 응답(ARS) 메뉴에서 전화 키패드 번호를 누른다.',
    input_schema: {
      type: 'object' as const,
      properties: { digits: { type: 'string', description: '누를 번호(0-9, *, #)' } },
      required: ['digits'],
    },
  },
];

/** 기록을 Claude 대화 형식으로: 상대의 말 = user, AI 의 말 = assistant. 같은 쪽이 이어지면 합친다. */
export function toMessages(transcript: CallTurn[]): BetaMessageParam[] {
  const out: { role: 'user' | 'assistant'; content: string }[] = [{ role: 'user', content: '(전화가 연결됐다)' }];
  for (const t of transcript) {
    const role = t.who === 'them' ? 'user' : 'assistant';
    const last = out[out.length - 1]!;
    if (last.role === role) last.content += `\n${t.text}`;
    else out.push({ role, content: t.text });
  }
  if (out[out.length - 1]!.role === 'assistant') out.push({ role: 'user', content: '(상대가 아무 말도 하지 않는다)' });
  return out;
}

export class AnthropicCallBrain implements CallBrain {
  private readonly client: Anthropic;
  private total: Usage = ZERO_USAGE;

  constructor(apiKey: string, readonly model = 'claude-haiku-5-5', fetchImpl?: typeof fetch) {
    this.client = new Anthropic({ apiKey, maxRetries: 1, ...(fetchImpl ? { fetch: fetchImpl } : {}) });
  }

  usage(): Usage {
    return this.total;
  }

  private add(u: { input_tokens?: number | null; output_tokens?: number | null; cache_read_input_tokens?: number | null; cache_creation_input_tokens?: number | null }) {
    this.total = addUsage(this.total, {
      inputTokens: u.input_tokens ?? 0,
      outputTokens: u.output_tokens ?? 0,
      cacheReadTokens: u.cache_read_input_tokens ?? 0,
      cacheWriteTokens: u.cache_creation_input_tokens ?? 0,
    });
  }

  private speedOptions() {
    // 전화는 응답 지연이 가장 중요하다: Haiku 는 생각 단계를 끄고, 노력 수준은 낮게.
    return {
      output_config: { effort: 'low' as const },
      ...(this.model === 'claude-haiku-5-5' ? { thinking: { type: 'disabled' as const } } : {}),
    };
  }

  async *reply(ctx: CallContext, transcript: CallTurn[], signal: AbortSignal): AsyncIterable<BrainEvent> {
    const stream = this.client.beta.messages.stream(
      {
        model: this.model,
        max_tokens: 400,
        system: [{ type: 'text', text: callAgentPrompt(ctx), cache_control: { type: 'ephemeral' } }],
        messages: toMessages(transcript),
        tools: TOOLS.map((t) => ({ ...t, eager_input_streaming: true })),
        ...this.speedOptions(),
      },
      { signal },
    );
    for await (const ev of stream) {
      if (ev.type === 'content_block_delta' && ev.delta.type === 'text_delta') yield { type: 'text', text: ev.delta.text };
    }
    const final = await stream.finalMessage();
    this.add(final.usage);
    if (final.stop_reason === 'refusal') {
      yield { type: 'text', text: '죄송합니다. 이 부분은 도와드리기 어렵습니다. 통화를 마치겠습니다.' };
      yield { type: 'end', summary: 'AI 가 이 요청을 처리할 수 없어 통화를 마쳤어요.', outcome: 'failed' };
      return;
    }
    // max_tokens 로 잘린 도구 입력은 쓰지 않는다.
    if (final.stop_reason !== 'tool_use') return;
    for (const block of final.content) {
      if (block.type !== 'tool_use') continue;
      if (block.name === 'end_call') {
        const p = EndInput.safeParse(block.input);
        yield p.success
          ? { type: 'end', summary: p.data.summary, outcome: p.data.outcome }
          : { type: 'end', summary: '통화를 마쳤어요. 자세한 내용은 통화 기록을 확인해 주세요.', outcome: 'partial' };
      } else if (block.name === 'send_digits') {
        const p = DigitsInput.safeParse(block.input);
        if (p.success) yield { type: 'digits', digits: p.data.digits };
      }
    }
  }

  async summarize(ctx: CallContext, transcript: CallTurn[]): Promise<{ summary: string; outcome: Outcome }> {
    const lines = transcript.map((t) => `${t.who === 'ai' ? 'AI' : '상대'}: ${t.text}`).join('\n');
    const res = await this.client.beta.messages.create({
      model: this.model,
      max_tokens: 400,
      ...this.speedOptions(),
      system:
        '전화 통화 기록을 보고 고객에게 보고할 결과를 정리한다. 반드시 JSON 한 줄로만 답한다: {"summary": "한국어 2~4문장", "outcome": "success|partial|failed"}. 기록에 없는 내용은 지어내지 않는다.',
      messages: [{ role: 'user', content: `통화 상대: ${ctx.targetName}\n목적: ${ctx.goal}\n\n통화 기록:\n${lines}` }],
    });
    this.add(res.usage);
    const text = res.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('');
    const m = text.match(/\{[\s\S]*\}/);
    const parsed = m ? EndInput.safeParse((() => { try { return JSON.parse(m[0]); } catch { return null; } })()) : null;
    return parsed?.success ? parsed.data : { summary: '통화가 끝났어요. 통화 기록을 확인해 주세요.', outcome: 'partial' };
  }
}

/**
 * 서버에 있는 AI 아무거나(Claude 가 크레딧 부족이면 Gemini 등)로 통화한다.
 * 전화는 지연이 중요해서 가벼운 모델(light)·빠른 모델 우선(fast)으로 부른다.
 */
export class RouterCallBrain implements CallBrain {
  model = 'auto';
  private total: Usage = ZERO_USAGE;

  constructor(private readonly router: AiRouter) {}

  usage(): Usage {
    return this.total;
  }

  async *reply(ctx: CallContext, transcript: CallTurn[], signal: AbortSignal): AsyncIterable<BrainEvent> {
    let end: Extract<BrainEvent, { type: 'end' }> | null = null;
    const digits: string[] = [];
    // end_call 뒤에는 AI 에게 더 묻지 않도록 안쪽 요청을 끊는다.
    const inner = new AbortController();
    const onAbort = () => inner.abort(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    const tools: ToolDef[] = [
      {
        name: 'end_call',
        description: TOOLS[0]!.description,
        inputSchema: TOOLS[0]!.input_schema,
        run: async (input) => {
          const p = EndInput.safeParse(input);
          end = p.success
            ? { type: 'end', summary: p.data.summary, outcome: p.data.outcome }
            : { type: 'end', summary: '통화를 마쳤어요. 자세한 내용은 통화 기록을 확인해 주세요.', outcome: 'partial' };
          queueMicrotask(() => inner.abort());
          return { result: '통화를 마쳤다. 더 말하지 않는다.' };
        },
      },
      {
        name: 'send_digits',
        description: TOOLS[1]!.description,
        inputSchema: TOOLS[1]!.input_schema,
        run: async (input) => {
          const p = DigitsInput.safeParse(input);
          if (!p.success) return { result: '번호 형식이 잘못됐다.', isError: true };
          digits.push(p.data.digits);
          return { result: `${p.data.digits} 를 눌렀다. 안내를 계속 듣는다. 지금은 아무 말도 하지 않아도 된다.` };
        },
      },
    ];
    const messages = toMessages(transcript).map((m) => ({ role: m.role, content: String(m.content) })) as ChatTurn[];
    let said = false;
    try {
      for await (const { event } of this.router.stream('light', { system: callAgentPrompt(ctx), messages, fast: true }, inner.signal, tools)) {
        while (digits.length) yield { type: 'digits', digits: digits.shift()! };
        if (event.type === 'text' && !end) {
          const t = event.text.replace(/\n+/g, ' ');
          if (t.trim()) {
            said = true;
            yield { type: 'text', text: t };
          }
        } else if (event.type === 'done') {
          this.total = addUsage(this.total, event.usage);
          this.model = event.model;
        }
      }
    } catch (e) {
      if (!end && !signal.aborted) throw e;
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
    while (digits.length) yield { type: 'digits', digits: digits.shift()! };
    if (end) {
      // 인사 없이 끊으면 무례하니, 아무 말도 안 했으면 짧은 인사를 붙인다.
      if (!said) yield { type: 'text', text: '감사합니다. 좋은 하루 되세요.' };
      yield end;
    }
  }

  async summarize(ctx: CallContext, transcript: CallTurn[]): Promise<{ summary: string; outcome: Outcome }> {
    const lines = transcript.map((t) => `${t.who === 'ai' ? 'AI' : '상대'}: ${t.text}`).join('\n');
    let text = '';
    for await (const { event } of this.router.stream(
      'light',
      {
        system:
          '전화 통화 기록을 보고 고객에게 보고할 결과를 정리한다. 반드시 JSON 한 줄로만 답한다: {"summary": "한국어 2~4문장", "outcome": "success|partial|failed"}. 기록에 없는 내용은 지어내지 않는다.',
        messages: [{ role: 'user', content: `통화 상대: ${ctx.targetName}\n목적: ${ctx.goal}\n\n통화 기록:\n${lines}` }],
        fast: true,
      },
      AbortSignal.timeout(30_000),
    )) {
      if (event.type === 'text') text += event.text;
      else if (event.type === 'done') {
        this.total = addUsage(this.total, event.usage);
        this.model = event.model;
      }
    }
    const m = text.match(/\{[\s\S]*\}/);
    const parsed = m ? EndInput.safeParse((() => { try { return JSON.parse(m[0]); } catch { return null; } })()) : null;
    return parsed?.success ? parsed.data : { summary: '통화가 끝났어요. 통화 기록을 확인해 주세요.', outcome: 'partial' };
  }
}
