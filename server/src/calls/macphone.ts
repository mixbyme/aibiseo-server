import { randomUUID, timingSafeEqual } from 'node:crypto';
import type { WebSocket } from 'ws';
import { TwilioError, type CreateCallParams, type Telephony } from './twilio.js';

/**
 * Mac 의 "전화" 앱(사용자의 아이폰 번호)으로 거는 전화.
 * 같은 Mac 에서 도는 "AI 전화 도우미" 앱이 /macphone/control 로 붙어 있어야 한다.
 * 도우미는 통화 소리를 Twilio ConversationRelay 와 같은 형식으로 /twilio/relay/... 에 주고받으므로
 * 통화 AI·기록·요약은 Twilio 와 똑같이 동작한다.
 */
export type StatusHandler = (callId: string, params: Record<string, string>) => Promise<void>;

const PROBLEM_TEXT: Record<string, string> = {
  not_connected: 'Mac 의 AI 전화 도우미가 꺼져 있어요',
  blackhole: 'Mac 에 가상 오디오(BlackHole)가 설치되지 않았어요',
  accessibility: 'AI 전화 도우미에 손쉬운 사용 권한이 없어요',
  microphone: 'AI 전화 도우미에 마이크 권한이 없어요',
  speech: 'AI 전화 도우미에 음성 인식 권한이 없어요',
};

export class MacPhone implements Telephony {
  private ws: WebSocket | null = null;
  private problems: string[] = ['not_connected'];
  private onStatus?: StatusHandler;
  private readonly sidToCall = new Map<string, string>();

  constructor(
    private readonly o: { key: string; localBase: string; log?: (m: string, e?: unknown) => void },
  ) {}

  private log(m: string, e?: unknown) {
    (this.o.log ?? ((x, y) => console.warn(x, y ?? '')))(m, e);
  }

  bindStatus(fn: StatusHandler) {
    this.onStatus = fn;
  }

  checkKey(key: string | null): boolean {
    if (!key || !this.o.key) return false;
    const a = Buffer.from(key);
    const b = Buffer.from(this.o.key);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  ready(): boolean {
    return this.ws !== null && this.ws.readyState === this.ws.OPEN && this.problems.length === 0;
  }

  notReadyReason(): string {
    return this.problems.map((p) => PROBLEM_TEXT[p] ?? p).join(', ') || '준비됨';
  }

  /** 도우미 앱이 제어 WebSocket 으로 붙었다. 새로 붙으면 이전 연결은 닫는다. */
  attach(ws: WebSocket) {
    if (this.ws && this.ws !== ws) this.ws.close(1000, 'replaced');
    this.ws = ws;
    this.problems = [];
    ws.on('message', (data) => {
      let m: { event?: string; problems?: unknown; sid?: string; status?: string; duration?: number };
      try {
        m = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (m.event === 'hello') {
        this.problems = Array.isArray(m.problems) ? m.problems.filter((p): p is string => typeof p === 'string') : [];
      } else if (m.event === 'status' && m.sid && m.status) {
        const callId = this.sidToCall.get(m.sid);
        if (!callId) return;
        if (['completed', 'no-answer', 'busy', 'failed', 'canceled'].includes(m.status)) this.sidToCall.delete(m.sid);
        void this.onStatus?.(callId, { CallStatus: m.status, CallDuration: String(m.duration ?? 0) }).catch((e) => this.log('Mac 통화 상태 처리 실패', e));
      }
    });
    ws.on('close', () => {
      if (this.ws === ws) {
        this.ws = null;
        this.problems = ['not_connected'];
      }
    });
  }

  private send(obj: Record<string, unknown>) {
    if (!this.ws || this.ws.readyState !== this.ws.OPEN) throw new TwilioError(PROBLEM_TEXT.not_connected!);
    this.ws.send(JSON.stringify(obj));
  }

  async createCall(p: CreateCallParams): Promise<{ sid: string }> {
    if (!this.ready()) throw new TwilioError(this.notReadyReason());
    const relay = /url="([^"]+)"/.exec(p.twiml)?.[1];
    const greeting = /welcomeGreeting="([^"]*)"/.exec(p.twiml)?.[1];
    const callId = /\/twilio\/calls\/([0-9a-f-]{36})\/status/.exec(p.statusCallback)?.[1];
    if (!relay || !callId) throw new TwilioError('통화 정보를 만들지 못했어요');
    // 도우미는 같은 Mac 에 있으니 공개 주소 대신 로컬 주소로 붙는다(지연 감소).
    const path = new URL(unxml(relay)).pathname;
    const sid = `mac-${randomUUID()}`;
    this.sidToCall.set(sid, callId);
    this.send({ cmd: 'dial', sid, number: p.to, relayUrl: `${this.o.localBase.replace(/\/$/, '')}${path}`, greeting: unxml(greeting ?? '') });
    return { sid };
  }

  async hangup(sid: string): Promise<void> {
    this.send({ cmd: 'hangup', sid });
  }

  /** Mac 전화는 외부 웹훅이 없다. */
  validSignature(): boolean {
    return false;
  }
}

function unxml(s: string): string {
  return s.replace(/&(lt|gt|amp|apos|quot);/g, (_, e: string) => ({ lt: '<', gt: '>', amp: '&', apos: "'", quot: '"' })[e]!);
}
