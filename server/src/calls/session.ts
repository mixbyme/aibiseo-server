import type { CallBrain, CallContext, CallTurn, Outcome } from './brain.js';

/**
 * Twilio ConversationRelay 한 통화의 대화 진행.
 * Twilio 가 상대의 말을 글자로 바꿔(prompt) 보내면, AI 의 답을 글자로 돌려주고(text) Twilio 가 한국어 음성으로 읽는다.
 * 전송(WebSocket)과 저장(DB)은 바깥에서 주입해 테스트할 수 있게 한다.
 */
export interface SessionStore {
  append(turns: CallTurn[]): Promise<void>;
  replaceLastAi(text: string): Promise<void>;
  setInProgress(providerCallId: string | undefined): Promise<void>;
  setResult(summary: string, outcome: Outcome): Promise<void>;
  closed(usage: ReturnType<CallBrain['usage']>, model: string): Promise<void>;
}

export interface SessionDeps {
  ctx: CallContext;
  greeting: string;
  brain: CallBrain;
  store: SessionStore;
  send: (msg: Record<string, unknown>) => void;
  log?: (msg: string, err?: unknown) => void;
  maxTurns?: number;
  now?: () => Date;
}

type Incoming =
  | { type: 'setup'; callSid?: string }
  | { type: 'prompt'; voicePrompt?: string; last?: boolean }
  | { type: 'interrupt'; utteranceUntilInterrupt?: string }
  | { type: 'dtmf'; digit?: string }
  | { type: 'error'; description?: string }
  | { type: string };

export class RelaySession {
  private transcript: CallTurn[] = [];
  private current?: AbortController;
  private turns = 0;
  private ended = false;
  private chain: Promise<void> = Promise.resolve();
  private readonly log: (m: string, e?: unknown) => void;
  private readonly now: () => Date;

  constructor(private readonly d: SessionDeps) {
    this.log = d.log ?? ((m, e) => console.warn(m, e ?? ''));
    this.now = d.now ?? (() => new Date());
  }

  /** 테스트·디버그용 */
  get history(): readonly CallTurn[] {
    return this.transcript;
  }

  private turn(who: CallTurn['who'], text: string): CallTurn {
    return { who, text, at: this.now().toISOString() };
  }

  /** 저장은 순서대로(동시에 여러 번 쓰지 않도록) */
  private persist(fn: () => Promise<void>) {
    this.chain = this.chain.then(fn).catch((e) => this.log('통화 기록 저장 실패', e));
    return this.chain;
  }

  async onMessage(raw: string): Promise<void> {
    let msg: Incoming;
    try {
      msg = JSON.parse(raw) as Incoming;
    } catch {
      return;
    }
    switch (msg.type) {
      case 'setup': {
        const sid = (msg as { callSid?: string }).callSid;
        const greet = this.turn('ai', this.d.greeting);
        this.transcript.push(greet);
        await this.persist(async () => {
          await this.d.store.setInProgress(sid);
          await this.d.store.append([greet]);
        });
        return;
      }
      case 'prompt': {
        const m = msg as { voicePrompt?: string; last?: boolean };
        const text = (m.voicePrompt ?? '').trim();
        if (!text || m.last === false || this.ended) return;
        this.current?.abort();
        const t = this.turn('them', text);
        this.transcript.push(t);
        void this.persist(() => this.d.store.append([t]));
        await this.respond();
        return;
      }
      case 'interrupt': {
        // 상대가 AI 말을 끊었다: 실제로 들린 부분까지만 기록한다.
        this.current?.abort();
        const heard = (msg as { utteranceUntilInterrupt?: string }).utteranceUntilInterrupt?.trim();
        const last = this.transcript[this.transcript.length - 1];
        if (last?.who === 'ai' && heard !== undefined) {
          last.text = heard ? `${heard}…` : '(말이 끊김)';
          void this.persist(() => this.d.store.replaceLastAi(last.text));
        }
        return;
      }
      case 'dtmf': {
        const digit = (msg as { digit?: string }).digit;
        if (digit) {
          const t = this.turn('them', `(상대가 ${digit} 번을 누름)`);
          this.transcript.push(t);
          void this.persist(() => this.d.store.append([t]));
        }
        return;
      }
      case 'error':
        this.log('ConversationRelay 오류', (msg as { description?: string }).description);
        return;
      default:
        return;
    }
  }

  private async respond(): Promise<void> {
    const maxTurns = this.d.maxTurns ?? 40;
    if (++this.turns > maxTurns) {
      await this.say('통화가 길어져 여기서 마치겠습니다. 감사합니다.');
      await this.finish('통화가 너무 길어져 AI 가 통화를 마쳤어요. 통화 기록을 확인해 주세요.', 'partial');
      return;
    }
    const abort = new AbortController();
    this.current = abort;
    let spoken = '';
    let end: { summary: string; outcome: Outcome } | undefined;
    const digits: string[] = [];
    try {
      for await (const ev of this.d.brain.reply(this.d.ctx, this.transcript, abort.signal)) {
        if (abort.signal.aborted) return;
        if (ev.type === 'text') {
          spoken += ev.text;
          this.d.send({ type: 'text', token: ev.text, last: false });
        } else if (ev.type === 'digits') {
          digits.push(ev.digits);
        } else {
          end = { summary: ev.summary, outcome: ev.outcome };
        }
      }
    } catch (e) {
      if (abort.signal.aborted) return;
      this.log('통화 AI 응답 실패', e);
      if (!spoken) {
        spoken = '죄송합니다. 잠시 문제가 생겨 통화를 마치겠습니다.';
        this.d.send({ type: 'text', token: spoken, last: false });
      }
      end = { summary: 'AI 응답 중 문제가 생겨 통화를 마쳤어요.', outcome: 'failed' };
    } finally {
      if (this.current === abort) this.current = undefined;
    }

    if (end && !spoken.trim()) {
      spoken = '감사합니다. 좋은 하루 보내세요.';
      this.d.send({ type: 'text', token: spoken, last: false });
    }
    this.d.send({ type: 'text', token: '', last: true });
    const turns: CallTurn[] = [];
    if (spoken.trim()) turns.push(this.turn('ai', spoken.trim()));
    for (const dg of digits) {
      this.d.send({ type: 'sendDigits', digits: dg });
      turns.push(this.turn('ai', `(${dg} 번을 누름)`));
    }
    this.transcript.push(...turns);
    if (turns.length) void this.persist(() => this.d.store.append(turns));
    if (end) await this.finish(end.summary, end.outcome);
  }

  private async say(text: string) {
    this.d.send({ type: 'text', token: text, last: true });
    const t = this.turn('ai', text);
    this.transcript.push(t);
    await this.persist(() => this.d.store.append([t]));
  }

  private async finish(summary: string, outcome: Outcome) {
    if (this.ended) return;
    this.ended = true;
    await this.persist(() => this.d.store.setResult(summary, outcome));
    // 마지막 인사를 읽을 시간을 준 뒤 끊는다(Twilio 는 읽기를 마친 뒤 end 를 처리한다).
    this.d.send({ type: 'end', handoffData: JSON.stringify({ outcome }) });
  }

  /** WebSocket 이 닫힘: 진행 중인 응답을 멈추고 비용을 기록한다. */
  async onClose(): Promise<void> {
    this.current?.abort();
    await this.chain;
    await this.d.store.closed(this.d.brain.usage(), this.d.brain.model).catch((e) => this.log('통화 비용 기록 실패', e));
  }
}
