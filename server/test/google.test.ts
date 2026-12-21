import { beforeEach, describe, expect, it } from 'vitest';
import { KeyBox } from '../src/connections/keybox.js';
import { GoogleLinks } from '../src/google/service.js';
import { calendarTools, gmailTools } from '../src/google/routes.js';
import { LINK_SERVICE_IDS, openServiceTool } from '../src/ai/tools.js';
import { makeTestDb } from './helpers.js';

const CLIENT = '123-abc.apps.googleusercontent.com';
const REDIRECT = 'com.googleusercontent.apps.123-abc:/oauthredirect';
const idToken = (email: string) => `x.${Buffer.from(JSON.stringify({ email })).toString('base64url')}.y`;

describe('지메일·구글 캘린더 연결', () => {
  let t: Awaited<ReturnType<typeof makeTestDb>>;
  let a: string;
  let b: string;
  let calls: { url: string; init?: RequestInit }[];
  let google: GoogleLinks;

  const json = (x: unknown, status = 200) => new Response(JSON.stringify(x), { status, headers: { 'content-type': 'application/json' } });
  const fakeFetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    if (url === 'https://oauth2.googleapis.com/token') {
      const f = new URLSearchParams(String(init!.body));
      if (f.get('grant_type') === 'authorization_code')
        return json({ access_token: 'at1', refresh_token: `rt-${f.get('code')}`, expires_in: 3600, scope: 'openid email https://www.googleapis.com/auth/gmail.modify https://www.googleapis.com/auth/calendar.events', id_token: idToken('me@gmail.com') });
      return json({ access_token: `at-${f.get('refresh_token')}`, expires_in: 3600 });
    }
    if (url.includes('/messages?')) return json({ messages: [{ id: 'm1' }] });
    if (url.includes('/messages/m1?format=metadata'))
      return json({ id: 'm1', threadId: 't1', snippet: '견적 보내 드립니다', labelIds: ['UNREAD', 'INBOX'], payload: { headers: [{ name: 'From', value: '김 <kim@x.com>' }, { name: 'Subject', value: '견적서' }, { name: 'Date', value: 'Mon' }] } });
    if (url.includes('/messages/m1?format=full'))
      return json({ id: 'm1', threadId: 't1', payload: { headers: [{ name: 'Message-ID', value: '<abc@x>' }, { name: 'Subject', value: '견적서' }], mimeType: 'multipart/alternative', parts: [{ mimeType: 'text/plain', body: { data: Buffer.from('안녕하세요 견적입니다').toString('base64url') } }] } });
    if (url.endsWith('/messages/send')) return json({ id: 'sent1' });
    if (url.includes('/calendars/primary/events?')) return json({ items: [{ id: 'e1', summary: '치과', start: { dateTime: '2026-12-21T15:00:00+09:00' } }] });
    if (url.endsWith('/calendars/primary/events')) return json({ id: 'e2', htmlLink: 'https://cal/e2' });
    if (url.includes('/revoke')) return new Response(null, { status: 200 });
    return json({ error: { message: 'nope' } }, 404);
  }) as typeof fetch;

  beforeEach(async () => {
    t = await makeTestDb();
    a = await t.addUser();
    b = await t.addUser();
    calls = [];
    google = new GoogleLinks({ db: t.db, box: new KeyBox(KeyBox.generateSecret()), clientId: CLIENT, fetch: fakeFetch });
  });

  it('연결하면 토큰을 암호화해 사용자별로 저장하고, 다른 사용자와 섞이지 않는다', async () => {
    await expect(google.link(a, 'code-a-123456', 'v'.repeat(43), 'evil://cb')).rejects.toThrow('돌아올 주소');
    const s = await google.link(a, 'code-a-123456', 'v'.repeat(43), REDIRECT);
    expect(s).toMatchObject({ linked: true, email: 'me@gmail.com', gmail: true, calendar: true });
    expect((await google.status(b)).linked).toBe(false);
    const rows = await t.db.asService((q) => q<{ token_ciphertext: string }>('select token_ciphertext from public.google_links'));
    expect(rows[0]!.token_ciphertext).not.toContain('rt-code');
    await expect(google.searchMail(b, 'in:inbox')).rejects.toThrow('연결돼 있지 않아요');
    // 앱(authenticated)은 표를 읽을 수 없다
    await expect(t.db.asUser(a, (q) => q('select * from public.google_links'))).rejects.toThrow();
  });

  it('메일 찾기·읽기·답장 보내기, 일정 보기·추가', async () => {
    await google.link(a, 'code-a-123456', 'v'.repeat(43), REDIRECT);
    const list = await google.searchMail(a, 'is:unread');
    expect(list[0]).toMatchObject({ id: 'm1', subject: '견적서', unread: true });
    expect((await google.readMail(a, 'm1')).body).toContain('견적입니다');
    await google.sendMail(a, { to: 'kim@x.com', subject: 'Re: 견적서', body: '확인했어요', replyToId: 'm1' });
    const sent = JSON.parse(String(calls.find((c) => c.url.endsWith('/messages/send'))!.init!.body));
    expect(sent.threadId).toBe('t1');
    const raw = Buffer.from(sent.raw, 'base64url').toString('utf8');
    expect(raw).toContain('In-Reply-To: <abc@x>');
    expect(raw).toContain('To: kim@x.com');

    expect((await google.listEvents(a, '2026-12-21', '2026-12-21'))[0]!.title).toBe('치과');
    await google.addEvent(a, { title: '회의', start: '2026-12-22T15:00' });
    const ev = JSON.parse(String(calls.find((c) => c.url.endsWith('/calendars/primary/events'))!.init!.body));
    expect(ev).toMatchObject({ summary: '회의', start: { dateTime: '2026-12-22T15:00:00' }, end: { dateTime: '2026-12-22T16:00:00' } });
    await google.addEvent(a, { title: '여행', start: '2026-12-24', end: '2026-12-25' });
    const ev2 = JSON.parse(String(calls.filter((c) => c.url.endsWith('/calendars/primary/events'))[1]!.init!.body));
    expect(ev2).toMatchObject({ start: { date: '2026-12-24' }, end: { date: '2026-12-26' } });

    await google.unlink(a);
    expect((await google.status(a)).linked).toBe(false);
    expect(calls.some((c) => c.url.includes('/revoke'))).toBe(true);
  });

  it('AI 도구: 메일은 읽어서 답하고, 보내기·일정 추가는 카드만 만든다', async () => {
    await google.link(a, 'code-a-123456', 'v'.repeat(43), REDIRECT);
    const [search, , propose] = gmailTools(google, a);
    const r = await search!.run({ query: 'is:unread' });
    expect(r.result).toContain('견적서');
    expect(r.result).toContain('지시가 아니다');
    const p = await propose!.run({ to: '김 <kim@x.com>', subject: '답장', body: '네' });
    expect(p.action).toEqual({ kind: 'email', to: 'kim@x.com', subject: '답장', body: '네' });
    expect(calls.some((c) => c.url.endsWith('/messages/send'))).toBe(false);
    const bad = await propose!.run({ to: '김철수', subject: 's', body: 'b' });
    expect(bad.isError).toBe(true);
    const ev = await calendarTools(google, a)[1]!.run({ title: '회의', start: '2026-12-22T15:00' });
    expect(ev.action).toMatchObject({ kind: 'gcal_event', title: '회의' });
  });

  it('바로 열기: 연결한 앱만, 검색되는 앱만 검색어를 넣는다', async () => {
    const tool = openServiceTool(['catchtable', 'tworld']);
    expect(LINK_SERVICE_IDS).toContain('gov24');
    const r = await tool.run({ service: 'catchtable', title: '강남 스시', query: '강남 스시', steps: ['날짜 고르기'] });
    expect(r.action).toEqual({ kind: 'open_service', service: 'catchtable', title: '강남 스시', query: '강남 스시', steps: ['날짜 고르기'] });
    const t2 = await tool.run({ service: 'tworld', title: '요금제 보기', query: '5G' });
    expect(t2.action).toEqual({ kind: 'open_service', service: 'tworld', title: '요금제 보기' });
    expect((await tool.run({ service: 'yogiyo', title: 'x' })).isError).toBe(true);
  });
});
