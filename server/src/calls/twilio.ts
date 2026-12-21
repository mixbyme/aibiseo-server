import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Twilio Programmable Voice REST API 를 SDK 없이 부른다(필요한 기능만, 의존성 최소화).
 * 키(Account SID / Auth Token)는 서버 환경 변수에만 둔다.
 */
export interface TwilioOptions {
  accountSid: string;
  authToken: string;
  fromNumber: string; // Twilio 에서 산 발신 번호(E.164)
  fetchImpl?: typeof fetch;
}

export interface CreateCallParams {
  to: string;
  twiml: string;
  statusCallback: string;
  timeLimitSec: number;
  ringTimeoutSec: number;
}

export class TwilioError extends Error {
  constructor(message: string, readonly code?: number, readonly status?: number) {
    super(message);
  }
}

export interface Telephony {
  createCall(p: CreateCallParams): Promise<{ sid: string }>;
  hangup(sid: string): Promise<void>;
  /** Twilio 가 보낸 웹훅이 진짜인지 확인한다(X-Twilio-Signature). */
  validSignature(url: string, params: Record<string, string>, signature: string | undefined): boolean;
  /** 지금 걸 수 있는지(Mac 전화처럼 도우미가 붙어 있어야 하는 경우). 없으면 항상 가능. */
  ready?(): boolean;
  notReadyReason?(): string;
}

export class TwilioClient implements Telephony {
  private readonly fetch: typeof fetch;
  constructor(private readonly o: TwilioOptions) {
    this.fetch = o.fetchImpl ?? fetch;
  }

  private async post(path: string, form: [string, string][]): Promise<Record<string, unknown>> {
    const res = await this.fetch(`https://api.twilio.com/2010-04-01/Accounts/${this.o.accountSid}${path}`, {
      method: 'POST',
      headers: {
        authorization: 'Basic ' + Buffer.from(`${this.o.accountSid}:${this.o.authToken}`).toString('base64'),
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams(form).toString(),
    });
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      throw new TwilioError(String(body.message ?? `Twilio 오류 ${res.status}`), Number(body.code) || undefined, res.status);
    }
    return body;
  }

  async createCall(p: CreateCallParams): Promise<{ sid: string }> {
    const body = await this.post('/Calls.json', [
      ['To', p.to],
      ['From', this.o.fromNumber],
      ['Twiml', p.twiml],
      ['StatusCallback', p.statusCallback],
      ['StatusCallbackMethod', 'POST'],
      ['StatusCallbackEvent', 'initiated'],
      ['StatusCallbackEvent', 'ringing'],
      ['StatusCallbackEvent', 'answered'],
      ['StatusCallbackEvent', 'completed'],
      ['TimeLimit', String(p.timeLimitSec)],
      ['Timeout', String(p.ringTimeoutSec)],
    ]);
    if (typeof body.sid !== 'string') throw new TwilioError('Twilio 응답에 통화 ID 가 없어요');
    return { sid: body.sid };
  }

  async hangup(sid: string): Promise<void> {
    await this.post(`/Calls/${encodeURIComponent(sid)}.json`, [['Status', 'completed']]);
  }

  validSignature(url: string, params: Record<string, string>, signature: string | undefined): boolean {
    return validTwilioSignature(this.o.authToken, url, params, signature);
  }
}

/** Twilio 서명 규칙: URL 뒤에 POST 파라미터를 이름순으로 이어 붙여 HMAC-SHA1(Auth Token) → Base64 */
export function validTwilioSignature(authToken: string, url: string, params: Record<string, string>, signature: string | undefined): boolean {
  if (!signature) return false;
  const data = url + Object.keys(params).sort().map((k) => k + params[k]).join('');
  const expected = createHmac('sha1', authToken).update(Buffer.from(data, 'utf8')).digest('base64');
  const a = Buffer.from(expected);
  const b = Buffer.from(signature);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function xmlEscape(s: string): string {
  return s.replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' })[c]!);
}
