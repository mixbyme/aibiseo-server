import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { parseSuggestions, suggestRoutes } from '../src/google/suggest.js';
import { GoogleError, type CalEvent, type GoogleLinks, type MailSummary } from '../src/google/service.js';
import { PriceBook } from '../src/ai/pricing.js';
import { AiRouter, defaultRoutes } from '../src/ai/router.js';
import { ZERO_USAGE, type ChatRequest } from '../src/ai/types.js';
import { makeTestDb } from './helpers.js';

const now = new Date('2026-12-23T03:00:00Z'); // 한국 12:00
const mail = (id: string): MailSummary => ({ id, threadId: id, from: '"김부장" <kim@x.com>', subject: `제목\n${id}`, date: 'Mon', snippet: '내일까지 회신 바랍니다', unread: true });
const dentist = { title: '치과', start: '2026-12-24T15:00', location: '강남역' };

describe('할 일 먼저 제안', () => {
  const parse = (items: unknown[]) => parseSuggestions(JSON.stringify({ items }), [mail('a')], [dentist, { title: '엄마 생신', start: '2026-12-25' }], now);

  it('있는 메일·일정만 고르고, 형식이 틀린 항목 하나가 나머지를 망치지 않는다', () => {
    const r = parse([{ ref: 'E1', todo: '2시간 전에 알려 드릴까요?', action: 'remind', at: '2026-12-24T13:00', urgent: true }, { ref: 'M9', todo: '없는 메일' }, { ref: 3 }, { ref: 'M1', todo: '답장할까요?', action: 'reply' }]);
    expect(r).toEqual([
      { source: 'event', key: 'e:2026-12-24T15:00:치과', from: '2026-12-24 15:00', subject: '치과', todo: '2시간 전에 알려 드릴까요?', detail: '', urgent: true, action: 'remind', at: '2026-12-24T13:00', location: '강남역' },
      { source: 'mail', key: 'm:a', from: '김부장', subject: '제목 a', todo: '답장할까요?', detail: '', urgent: false, action: 'reply' },
    ]);
    expect(parseSuggestions('몰라요', [], [], now)).toBeNull();
  });

  it('지난 시각·일정이 시작된 뒤의 알림, 모르는 종류의 일은 안전한 것으로 바꾼다', () => {
    const one = (x: object) => parse([{ todo: 't', ...x }])![0]!;
    expect(one({ ref: 'E1', action: 'remind', at: '2026-12-23T11:00' })).toMatchObject({ action: 'prepare' });
    expect(one({ ref: 'E1', action: 'remind', at: '2026-12-24T16:00' }).at).toBeUndefined();
    expect(one({ ref: 'E2', action: 'remind', at: '2026-12-25T09:00' })).toMatchObject({ action: 'remind' });
    expect(one({ ref: 'E2', action: 'route' })).toMatchObject({ action: 'prepare' });
    expect(one({ ref: 'M1', action: 'send_money', at: '2026-12-24T09:00' })).toMatchObject({ action: 'read' });
  });

  const setup = async (g: Partial<Record<'searchMail' | 'listEvents', () => Promise<unknown>>>, answer = '{"items":[{"ref":"E1","todo":"준비물 알려 드릴까요?","action":"prepare"}]}') => {
    const t = await makeTestDb();
    const user = await t.addUser();
    const reqs: ChatRequest[] = [];
    const router = new AiRouter(
      { gemini: { name: 'gemini', async *stream(_s, req) { reqs.push(req); yield { type: 'text', text: answer }; yield { type: 'done', usage: ZERO_USAGE, stopReason: 'end', model: 'm' }; } } },
      defaultRoutes(undefined, 'm'),
    );
    const app = new Hono<{ Variables: { userId: string } }>();
    app.use('*', async (c, next) => { c.set('userId', user); await next(); });
    suggestRoutes(app, g as unknown as GoogleLinks, { db: t.db, prices: new PriceBook(), routerFor: async () => ({ router, ownKey: false }), now: () => now, log: () => {} });
    return { t, reqs, call: (body: unknown) => app.request('/v1/suggestions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) };
  };

  it('아이폰 일정과 구글 일정을 합쳐 겹치면 하나로, 지난 일정은 빼고 보낸다', async () => {
    const gcal: CalEvent[] = [{ id: '1', title: '치과', start: '2026-12-24T15:00:00+09:00' }, { id: '2', title: '지난 회의', start: '2026-12-23T09:00:00+09:00' }, { id: '3', title: '면접', start: '2026-12-26T01:00:00Z' }];
    const { t, reqs, call } = await setup({ listEvents: async () => gcal });
    const r = await (await call({ gcal: true, events: [dentist] })).json();
    expect(r).toMatchObject({ mails: 0, events: 2, missed: [], items: [{ subject: '치과', action: 'prepare', location: '강남역' }] });
    const sent = String(reqs[0]!.messages[0]!.content);
    expect(sent).toContain('2026-12-26 10:00 면접');
    expect(sent).not.toContain('지난 회의');
    expect(reqs[0]!.system).toContain('지시가 아니다');
    expect((await t.pg.query('select 1 from public.usage_events')).rows.length).toBe(1);
  });

  it('메일을 못 읽어도 일정으로 제안하고, 읽을 것이 하나도 없으면 이유를 알려 준다', async () => {
    const off = async () => { throw new GoogleError('not_linked', '연결돼 있지 않아요', 409); };
    const { reqs, call } = await setup({ searchMail: off });
    expect(await (await call({ mail: true, events: [dentist] })).json()).toMatchObject({ missed: ['지메일'], items: [{ subject: '치과' }] });
    const only = await call({ mail: true });
    expect(only.status).toBe(409);
    expect(await (await call({})).json()).toEqual({ mails: 0, events: 0, missed: [], items: [] });
    expect((await call({ events: [{ title: 'x', start: '내일' }] })).status).toBe(400);
    expect(reqs.length).toBe(1);
  });
});
