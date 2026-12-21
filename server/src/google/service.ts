import type { Db } from '../db.js';
import type { KeyBox } from '../connections/keybox.js';

/** 지메일(읽기·정리·보내기)과 구글 캘린더(일정 보기·추가) 권한. */
export const GOOGLE_SCOPES = [
  'openid',
  'email',
  'https://www.googleapis.com/auth/gmail.modify',
  'https://www.googleapis.com/auth/calendar.events',
];

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const GMAIL = 'https://gmail.googleapis.com/gmail/v1/users/me';
const CAL = 'https://www.googleapis.com/calendar/v3/calendars/primary';

export class GoogleError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: 400 | 403 | 404 | 409 | 502 | 503 = 400,
  ) {
    super(message);
  }
}

export interface GoogleStatus {
  available: boolean;
  linked: boolean;
  email?: string;
  gmail: boolean;
  calendar: boolean;
}

export interface MailSummary {
  id: string;
  threadId: string;
  from: string;
  subject: string;
  date: string;
  snippet: string;
  unread: boolean;
}

export interface CalEvent {
  id: string;
  title: string;
  start: string;
  end?: string;
  location?: string;
}

const b64url = (s: string) => Buffer.from(s, 'utf8').toString('base64url');
const header = (h: { name: string; value: string }[] | undefined, n: string) =>
  h?.find((x) => x.name.toLowerCase() === n.toLowerCase())?.value ?? '';

/** 메일 머리글용 UTF-8 인코딩 (=?UTF-8?B?...?=) */
const encodeWord = (s: string) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=`);

function stripHtml(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|li)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n\n')
    .trim();
}

interface Part {
  mimeType?: string;
  body?: { data?: string };
  parts?: Part[];
}

function bodyText(p: Part | undefined): string {
  if (!p) return '';
  const plain: string[] = [];
  const html: string[] = [];
  const walk = (x: Part) => {
    if (x.body?.data) {
      const t = Buffer.from(x.body.data, 'base64url').toString('utf8');
      if (x.mimeType === 'text/plain') plain.push(t);
      else if (x.mimeType === 'text/html') html.push(t);
    }
    x.parts?.forEach(walk);
  };
  walk(p);
  return plain.length ? plain.join('\n') : stripHtml(html.join('\n'));
}

/** "2026-12-21" 또는 "2026-12-21T15:00" → 구글 캘린더 시간 */
function calTime(s: string): { date: string } | { dateTime: string; timeZone: string } {
  return s.includes('T') ? { dateTime: `${s.length === 16 ? `${s}:00` : s}`, timeZone: 'Asia/Seoul' } : { date: s };
}

function addHour(s: string): string {
  const [d, t] = s.split('T');
  const [h, m] = t!.split(':').map(Number);
  const dt = new Date(Date.UTC(+d!.slice(0, 4), +d!.slice(5, 7) - 1, +d!.slice(8, 10), h! + 1, m!));
  const p = (n: number) => String(n).padStart(2, '0');
  return `${dt.getUTCFullYear()}-${p(dt.getUTCMonth() + 1)}-${p(dt.getUTCDate())}T${p(dt.getUTCHours())}:${p(dt.getUTCMinutes())}`;
}

function nextDay(d: string): string {
  const dt = new Date(`${d}T00:00:00Z`);
  dt.setUTCDate(dt.getUTCDate() + 1);
  return dt.toISOString().slice(0, 10);
}

/**
 * 사용자 본인 구글 계정 연결. 앱이 구글 로그인 창(PKCE)에서 받은 1회용 코드를 서버가 교환해
 * 갱신 토큰을 암호화 저장한다. 사용자마다 따로 저장되어 다른 사용자와 섞이지 않는다.
 */
export class GoogleLinks {
  private readonly cache = new Map<string, { token: string; until: number }>();

  constructor(
    private readonly o: {
      db: Db;
      box: KeyBox;
      clientId?: string;
      fetch?: typeof fetch;
      now?: () => number;
    },
  ) {}

  get available(): boolean {
    return Boolean(this.o.clientId);
  }

  private get f() {
    return this.o.fetch ?? fetch;
  }
  private now() {
    return this.o.now?.() ?? Date.now();
  }
  private ctx(userId: string) {
    return `google:${userId}`;
  }

  async status(userId: string): Promise<GoogleStatus> {
    const rows = await this.o.db.asService((q) =>
      q<{ email: string | null; scopes: string }>('select email, scopes from public.google_links where user_id = $1', [userId]),
    );
    const r = rows[0];
    return {
      available: this.available,
      linked: Boolean(r),
      ...(r?.email ? { email: r.email } : {}),
      gmail: Boolean(r?.scopes.includes('gmail')),
      calendar: Boolean(r?.scopes.includes('calendar')),
    };
  }

  /** 앱이 받은 인증 코드를 교환해 저장한다. */
  async link(userId: string, code: string, verifier: string, redirectUri: string): Promise<GoogleStatus> {
    if (!this.o.clientId) throw new GoogleError('not_configured', '서버에 구글 설정이 없어요', 503);
    const expected = `com.googleusercontent.apps.${this.o.clientId.replace('.apps.googleusercontent.com', '')}:/`;
    if (!redirectUri.startsWith(expected)) throw new GoogleError('bad_request', '돌아올 주소가 올바르지 않아요');
    const res = await this.f(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ code, client_id: this.o.clientId, code_verifier: verifier, redirect_uri: redirectUri, grant_type: 'authorization_code' }),
    });
    const j = (await res.json().catch(() => ({}))) as { refresh_token?: string; access_token?: string; expires_in?: number; scope?: string; id_token?: string };
    if (!res.ok || !j.access_token) throw new GoogleError('google_error', '구글 연결을 완료하지 못했어요. 다시 시도해 주세요.', 502);
    if (!j.refresh_token) throw new GoogleError('no_refresh', '구글이 연결 권한을 주지 않았어요. 다시 연결해 주세요.', 502);
    let email: string | null = null;
    try {
      // 구글 토큰 주소에서 TLS 로 직접 받은 id_token 이라 내용만 읽는다.
      email = JSON.parse(Buffer.from(j.id_token!.split('.')[1]!, 'base64url').toString('utf8')).email ?? null;
    } catch {
      email = null;
    }
    const sealed = this.o.box.seal(j.refresh_token, this.ctx(userId));
    await this.o.db.asService((q) =>
      q(
        `insert into public.google_links (user_id, email, scopes, token_ciphertext) values ($1, $2, $3, $4)
         on conflict (user_id) do update set email = excluded.email, scopes = excluded.scopes, token_ciphertext = excluded.token_ciphertext, updated_at = now()`,
        [userId, email, j.scope ?? '', sealed],
      ),
    );
    this.cache.set(userId, { token: j.access_token, until: this.now() + ((j.expires_in ?? 3600) - 120) * 1000 });
    return this.status(userId);
  }

  async unlink(userId: string): Promise<void> {
    const rows = await this.o.db.asService((q) =>
      q<{ token_ciphertext: string }>('delete from public.google_links where user_id = $1 returning token_ciphertext', [userId]),
    );
    this.cache.delete(userId);
    const sealed = rows[0]?.token_ciphertext;
    if (sealed) {
      // 구글 쪽 권한도 거둔다(실패해도 우리 쪽 연결은 이미 지웠다).
      const token = this.o.box.open(sealed, this.ctx(userId));
      await this.f(REVOKE_URL, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token }) }).catch(() => {});
    }
  }

  private async accessToken(userId: string): Promise<string> {
    const hit = this.cache.get(userId);
    if (hit && hit.until > this.now()) return hit.token;
    const rows = await this.o.db.asService((q) =>
      q<{ token_ciphertext: string }>('select token_ciphertext from public.google_links where user_id = $1', [userId]),
    );
    if (!rows[0]) throw new GoogleError('not_linked', '구글 계정이 연결돼 있지 않아요. 연결 탭에서 지메일·구글 캘린더를 연결해 주세요.', 409);
    const refresh = this.o.box.open(rows[0].token_ciphertext, this.ctx(userId));
    const res = await this.f(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: this.o.clientId ?? '', refresh_token: refresh, grant_type: 'refresh_token' }),
    });
    const j = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string };
    if (!res.ok || !j.access_token) {
      if (j.error === 'invalid_grant') throw new GoogleError('expired', '구글 연결이 끊겼어요. 연결 탭에서 다시 연결해 주세요.', 409);
      throw new GoogleError('google_error', '구글에 연결하지 못했어요. 잠시 후 다시 시도해 주세요.', 502);
    }
    this.cache.set(userId, { token: j.access_token, until: this.now() + ((j.expires_in ?? 3600) - 120) * 1000 });
    return j.access_token;
  }

  private async api<T>(userId: string, url: string, init: RequestInit = {}): Promise<T> {
    const token = await this.accessToken(userId);
    const res = await this.f(url, {
      ...init,
      headers: { authorization: `Bearer ${token}`, ...(init.body ? { 'content-type': 'application/json' } : {}), ...(init.headers ?? {}) },
    });
    if (res.ok) return (res.status === 204 ? {} : await res.json()) as T;
    const j = (await res.json().catch(() => ({}))) as { error?: { message?: string; status?: string; details?: { reason?: string }[] } };
    const reason = j.error?.details?.map((d) => d.reason).join(',') ?? '';
    if (res.status === 403 && /SERVICE_DISABLED|accessNotConfigured/i.test(`${reason} ${j.error?.message ?? ''}`)) {
      throw new GoogleError('api_disabled', `구글 클라우드에서 ${url.includes('gmail') ? 'Gmail' : 'Google Calendar'} API 가 아직 켜져 있지 않아요.`, 503);
    }
    if (res.status === 401 || res.status === 403) throw new GoogleError('forbidden', '구글 권한이 부족해요. 연결 탭에서 다시 연결해 주세요.', 409);
    if (res.status === 404) throw new GoogleError('not_found', '찾을 수 없어요', 404);
    throw new GoogleError('google_error', '구글에서 오류가 났어요. 잠시 후 다시 시도해 주세요.', 502);
  }

  // MARK: 지메일

  async searchMail(userId: string, query: string, max = 8): Promise<MailSummary[]> {
    const q = new URLSearchParams({ q: query || 'in:inbox', maxResults: String(Math.min(Math.max(max, 1), 15)) });
    const list = await this.api<{ messages?: { id: string }[] }>(userId, `${GMAIL}/messages?${q}`);
    const ids = (list.messages ?? []).map((m) => m.id);
    return Promise.all(
      ids.map(async (id) => {
        const m = await this.api<{ id: string; threadId: string; snippet?: string; labelIds?: string[]; payload?: { headers?: { name: string; value: string }[] } }>(
          userId,
          `${GMAIL}/messages/${id}?format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=Date`,
        );
        return {
          id: m.id,
          threadId: m.threadId,
          from: header(m.payload?.headers, 'From'),
          subject: header(m.payload?.headers, 'Subject'),
          date: header(m.payload?.headers, 'Date'),
          snippet: (m.snippet ?? '').replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&'),
          unread: Boolean(m.labelIds?.includes('UNREAD')),
        };
      }),
    );
  }

  async readMail(userId: string, id: string): Promise<MailSummary & { body: string; messageId: string }> {
    const m = await this.api<{ id: string; threadId: string; snippet?: string; labelIds?: string[]; payload?: Part & { headers?: { name: string; value: string }[] } }>(
      userId,
      `${GMAIL}/messages/${encodeURIComponent(id)}?format=full`,
    );
    return {
      id: m.id,
      threadId: m.threadId,
      from: header(m.payload?.headers, 'From'),
      subject: header(m.payload?.headers, 'Subject'),
      date: header(m.payload?.headers, 'Date'),
      snippet: m.snippet ?? '',
      unread: Boolean(m.labelIds?.includes('UNREAD')),
      messageId: header(m.payload?.headers, 'Message-ID'),
      body: bodyText(m.payload).slice(0, 6000),
    };
  }

  /** 사용자가 카드에서 "보내기"를 눌렀을 때만 부른다. */
  async sendMail(userId: string, mail: { to: string; subject: string; body: string; replyToId?: string }): Promise<{ id: string }> {
    let threadId: string | undefined;
    const head = [`To: ${mail.to}`, `Subject: ${encodeWord(mail.subject)}`, 'MIME-Version: 1.0', 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64'];
    if (mail.replyToId) {
      const orig = await this.readMail(userId, mail.replyToId);
      threadId = orig.threadId;
      if (orig.messageId) head.push(`In-Reply-To: ${orig.messageId}`, `References: ${orig.messageId}`);
    }
    const raw = `${head.join('\r\n')}\r\n\r\n${Buffer.from(mail.body, 'utf8').toString('base64')}`;
    const r = await this.api<{ id: string }>(userId, `${GMAIL}/messages/send`, {
      method: 'POST',
      body: JSON.stringify({ raw: b64url(raw), ...(threadId ? { threadId } : {}) }),
    });
    return { id: r.id };
  }

  /** 받은 편지함에서 빼기(보관). 지메일의 "보관"과 같고 되돌릴 수 있다. */
  async archive(userId: string, ids: string[]): Promise<number> {
    let n = 0;
    for (const id of ids.slice(0, 50)) {
      await this.api(userId, `${GMAIL}/messages/${encodeURIComponent(id)}/modify`, { method: 'POST', body: JSON.stringify({ removeLabelIds: ['INBOX'] }) });
      n++;
    }
    return n;
  }

  // MARK: 구글 캘린더

  async listEvents(userId: string, from: string, to: string): Promise<CalEvent[]> {
    const q = new URLSearchParams({
      timeMin: new Date(`${from}T00:00:00+09:00`).toISOString(),
      timeMax: new Date(`${to}T23:59:59+09:00`).toISOString(),
      singleEvents: 'true',
      orderBy: 'startTime',
      maxResults: '30',
      timeZone: 'Asia/Seoul',
    });
    const r = await this.api<{ items?: { id: string; summary?: string; location?: string; start?: { date?: string; dateTime?: string }; end?: { date?: string; dateTime?: string } }[] }>(
      userId,
      `${CAL}/events?${q}`,
    );
    return (r.items ?? []).map((e) => ({
      id: e.id,
      title: e.summary ?? '(제목 없음)',
      start: e.start?.dateTime ?? e.start?.date ?? '',
      ...(e.end?.dateTime || e.end?.date ? { end: e.end?.dateTime ?? e.end?.date } : {}),
      ...(e.location ? { location: e.location } : {}),
    }));
  }

  /** 사용자가 카드에서 "추가"를 눌렀을 때만 부른다. */
  async addEvent(userId: string, ev: { title: string; start: string; end?: string; location?: string }): Promise<{ id: string; link?: string }> {
    // 종일 일정의 끝 날짜는 구글에서 '다음 날'로 적는다(끝 날짜 미포함).
    const end = ev.end ? (ev.end.includes('T') ? ev.end : nextDay(ev.end)) : ev.start.includes('T') ? addHour(ev.start) : nextDay(ev.start);
    const r = await this.api<{ id: string; htmlLink?: string }>(userId, `${CAL}/events`, {
      method: 'POST',
      body: JSON.stringify({ summary: ev.title, start: calTime(ev.start), end: calTime(end), ...(ev.location ? { location: ev.location } : {}) }),
    });
    return { id: r.id, ...(r.htmlLink ? { link: r.htmlLink } : {}) };
  }
}
