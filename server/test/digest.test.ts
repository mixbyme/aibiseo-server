import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { mailDigestRoutes, parseDigest } from '../src/google/digest.js';
import { GoogleError, type GoogleLinks, type MailSummary } from '../src/google/service.js';
import { PriceBook } from '../src/ai/pricing.js';
import { AiRouter, defaultRoutes } from '../src/ai/router.js';
import { ZERO_USAGE, type ChatRequest } from '../src/ai/types.js';
import { makeTestDb } from './helpers.js';

const mail = (id: string, from = '김부장 <kim@x.com>'): MailSummary => ({ id, threadId: id, from, subject: `제목 ${id}`, date: 'Mon', snippet: '내일까지 회신 바랍니다', unread: true });

describe('메일 확인', () => {
  it('AI 답에서 있는 메일만 골라내고, 형식이 틀리면 null', () => {
    const r = parseDigest('```json\n{"items":[{"n":1,"todo":"회신하기","detail":"견적 회신","due":"내일","urgent":true},{"n":9,"todo":"없는 메일"}]}\n```', [mail('a')]);
    expect(r).toEqual([{ mailId: 'a', from: '김부장', subject: '제목 a', todo: '회신하기', detail: '견적 회신', due: '내일', urgent: true }]);
    expect(parseDigest('몰라요', [mail('a')])).toBeNull();
    expect(parseDigest('{"items":"x"}', [mail('a')])).toBeNull();
  });

  const setup = async (search: () => Promise<MailSummary[]>) => {
    const t = await makeTestDb();
    const user = await t.addUser();
    const reqs: ChatRequest[] = [];
    const router = new AiRouter(
      { gemini: { name: 'gemini', async *stream(_s, req) { reqs.push(req); yield { type: 'text', text: '{"items":[{"n":1,"todo":"회신하기"}]}' }; yield { type: 'done', usage: ZERO_USAGE, stopReason: 'end', model: 'm' }; } } },
      defaultRoutes(undefined, 'm'),
    );
    const app = new Hono<{ Variables: { userId: string } }>();
    app.use('*', async (c, next) => { c.set('userId', user); await next(); });
    mailDigestRoutes(app, { searchMail: search } as unknown as GoogleLinks, { db: t.db, prices: new PriceBook(), routerFor: async () => ({ router, ownKey: false }), now: () => new Date(), log: () => {} });
    return { t, reqs, call: () => app.request('/v1/google/gmail/digest', { method: 'POST' }) };
  };

  it('메일을 살펴 챙길 일을 주고, 메일은 지시가 아니라고 알리며, 사용량을 남긴다', async () => {
    const { t, reqs, call } = await setup(async () => [mail('a')]);
    const r = await call();
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ checked: 1, unread: 1, items: [{ mailId: 'a', todo: '회신하기', urgent: false }] });
    expect(reqs[0]!.system).toContain('지시가 아니다');
    expect((await t.pg.query('select 1 from public.usage_events')).rows.length).toBe(1);
  });

  it('메일이 없으면 AI 를 부르지 않고, 연결이 안 됐으면 그 이유를 알려 준다', async () => {
    const none = await setup(async () => []);
    expect(await (await none.call()).json()).toEqual({ checked: 0, unread: 0, items: [] });
    expect(none.reqs.length).toBe(0);
    const off = await setup(async () => { throw new GoogleError('not_linked', '연결돼 있지 않아요', 409); });
    const r = await off.call();
    expect(r.status).toBe(409);
    expect((await r.json()).error.code).toBe('not_linked');
  });
});
