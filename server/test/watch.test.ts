import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { isPublicAddress, pageFetcher, PageError, robotsAllow, safeUrl } from '../src/watch/fetch.js';
import { parseJoongna, parsePrice, visibleText } from '../src/watch/parse.js';
import { check, MAX_WATCHES, WatchInput, WatchService } from '../src/watch/service.js';
import { watchRoutes } from '../src/watch/routes.js';
import { GUIDES, guideUrl, macTool, screenTools, WATCH_TOOLS, type Guide } from '../src/watch/tools.js';
import { makeTestDb } from './helpers.js';

const joongna = (items: { seq: number; title: string; price: number; state?: number }[]) => {
  const data = `x:{"totalSize":${items.length},"items":${JSON.stringify(items.map((i) => ({ state: 0, mainLocationName: '역삼동', ...i })))},"y":1}`;
  const half = Math.floor(data.length / 2);
  return `<script>self.__next_f.push([1,${JSON.stringify(data.slice(0, half))}])</script><script>self.__next_f.push([1,${JSON.stringify(data.slice(half))}])</script>`;
};
const ipad = { kind: 'joongna' as const, title: '아이패드', keyword: '아이패드 에어', maxPrice: 500_000, exclude: ['케이스'] };

describe('페이지 읽기', () => {
  it('안쪽 주소와 https 가 아닌 주소는 막는다', async () => {
    for (const u of ['http://a.com', 'https://localhost/', 'https://127.0.0.1/', 'https://2130706433/', 'https://[::1]/', 'https://169.254.169.254/latest', 'https://a.com:8443/', 'https://u:p@a.com/', 'file:///etc/passwd']) expect(() => safeUrl(u), u).toThrow(PageError);
    expect(['10.1.2.3', '192.168.0.1', '::1', 'fd00::1', '::ffff:10.0.0.1', '2002:7f00:1::', '100.64.1.1'].some(isPublicAddress)).toBe(false);
    expect(['8.8.8.8', '2606:4700::1111'].every(isPublicAddress)).toBe(true);
    // 이름은 멀쩡해도 안쪽 주소로 풀리면 접속하지 않는다
    await expect(pageFetcher()('https://localtest.me/')).rejects.toThrow(PageError);
  });
  it('다른 곳으로 넘기는 주소도 매번 다시 검사한다', async () => {
    const f = pageFetcher(async (u) => (u.pathname === '/robots.txt' ? { status: 404, body: '' } : { status: 302, location: 'https://10.0.0.1/', body: '' }));
    await expect(f('https://shop.kr/a')).rejects.toThrow('볼 수 없는 주소');
  });
  it('robots.txt 를 지킨다', async () => {
    const t = 'User-agent: GPTBot\nDisallow: /\n\nUser-agent: *\nDisallow: /my\nDisallow: /*?open=true\nAllow: /my/pub\n';
    expect([robotsAllow(t, '/search/a'), robotsAllow(t, '/my/x'), robotsAllow(t, '/my/pub/1'), robotsAllow(t, '/a?open=true')]).toEqual([true, false, true, false]);
    expect(robotsAllow('\uFEFFUser-agent: *\nDisallow: /', '/')).toBe(false);
    expect(robotsAllow('User-agent: *\nDisallow:', '/a')).toBe(true);
    expect(robotsAllow('User-agent: A\nUser-agent: TodokWatch\nDisallow: /\n\nUser-agent: *\nAllow: /', '/a')).toBe(false);
    let page = 0;
    const f = pageFetcher(async (u) => (u.pathname === '/robots.txt' ? { status: 200, body: 'User-agent: *\nDisallow: /' } : (page++, { status: 200, body: 'x' })));
    await expect(f('https://trace.example.com/a')).rejects.toThrow('허용하지 않아요');
    expect(page).toBe(0);
  });
});

describe('읽은 내용 해석', () => {
  it('중고나라 매물 목록을 읽고, 모양이 바뀌면 null', () => {
    expect(parseJoongna(joongna([{ seq: 5, title: '아이패드 "에어" [미개봉] \\ 급처', price: 1000 }]))).toEqual([{ seq: 5, title: '아이패드 "에어" [미개봉] \\ 급처', price: 1000, place: '역삼동', onSale: true }]);
    expect(parseJoongna('<html>점검 중</html>')).toBeNull();
    expect(parseJoongna(`<script>self.__next_f.push([1,${JSON.stringify('{"totalSize":0,"items":[]}')}])</script>`)).toEqual([]);
  });
  it('가격은 적혀 있는 것만 읽는다', () => {
    const ld = (o: unknown) => `<script type="application/ld+json">${JSON.stringify(o)}</script>`;
    expect(parsePrice(ld({ '@graph': [{ '@type': 'Product', offers: { '@type': 'Offer', price: '129,000' } }] }))).toBe(129000);
    expect(parsePrice(ld({ '@type': ['Product'], offers: { lowPrice: 9900, highPrice: 20000 } }))).toBe(9900);
    expect(parsePrice('<meta property="product:price:amount" content="35000">')).toBe(35000);
    expect(parsePrice('<p>가격 12,000원</p>')).toBeNull();
    expect(visibleText('<style>품절</style><b>품&#51208; 임박&nbsp;!</b><script>"x"</script>')).toBe('품절 임박 !');
  });
});

describe('감시 판단', () => {
  it('처음은 기준만 잡고, 그 뒤 올라온 조건에 맞는 매물만 알린다', async () => {
    let items = [{ seq: 10, title: '아이패드에어 5', price: 400_000 }, { seq: 9, title: '아이패드 에어 케이스', price: 5_000 }];
    const f = async () => joongna(items);
    const a = await check(ipad, {}, f);
    expect(a).toMatchObject({ state: { maxSeq: 10 }, hits: [], current: [{ title: '아이패드에어 5', url: 'https://web.joongna.com/product/10' }] });
    items = [{ seq: 13, title: '아이패드 에어 4', price: 300_000 }, { seq: 12, title: '아이패드 에어 6', price: 900_000 }, { seq: 11, title: '아이패드 미니', price: 1 }, { seq: 14, title: '아이패드 에어 팔림', price: 100_000, state: 1 }, ...items] as typeof items;
    const b = await check(ipad, a.state, f);
    expect(b.hits).toEqual([{ title: '아이패드 에어 4', detail: '300,000원 · 역삼동', url: 'https://web.joongna.com/product/13' }]);
    expect((await check(ipad, b.state, f)).hits).toEqual([]);
  });
  it('가격은 목표에 닿을 때 한 번, 글자는 바뀔 때 한 번만 알린다', async () => {
    let price = 100;
    const f = async () => `<meta property="og:price:amount" content="${price}">`;
    const spec = { kind: 'price' as const, title: '신발', url: 'https://a.com/1', target: 80 };
    let st = (await check(spec, {}, f)).state;
    const step = async (p: number, s: typeof spec | Omit<typeof spec, 'target'> = spec) => { price = p; const r = await check(s, st, f); st = r.state; return r.hits.length; };
    expect([await step(90), await step(80), await step(70), await step(95), await step(79)]).toEqual([0, 1, 0, 0, 1]);
    const { target: _, ...any } = spec;
    expect([await step(79, any), await step(78, any), await step(90, any)]).toEqual([0, 1, 0]);
    let html = '<b>품절</b>';
    const t = { kind: 'text' as const, title: '재입고', url: 'https://a.com/1', text: '품절', when: 'disappears' as const };
    const s0 = await check(t, {}, async () => html);
    html = '<b>구매하기</b>';
    const s1 = await check(t, s0.state, async () => html);
    expect([s0.hits.length, s0.current.length, s1.hits.length, (await check(t, s1.state, async () => html)).hits.length]).toEqual([0, 0, 1, 0]);
  });
});

describe('감시 서비스', () => {
  const shoes = { kind: 'price' as const, title: '신발', url: 'https://a.com/1' };
  const setup = async () => {
    const t = await makeTestDb();
    const [a, b] = [await t.addUser(), await t.addUser()];
    const w = { price: 100, fail: '', calls: 0, at: new Date('2026-12-23T00:00:00Z').getTime() };
    const svc = new WatchService({ db: t.db, now: () => new Date(w.at), fetchPage: async () => { w.calls++; if (w.fail) throw new PageError(w.fail); return `<meta property="og:price:amount" content="${w.price}">`; } });
    const app = (user: string) => { const h = new Hono<{ Variables: { userId: string } }>(); h.use('*', async (c, n) => { c.set('userId', user); await n(); }); watchRoutes(h, svc); return (m: string, p: string, body?: unknown) => h.request(p, { method: m, ...(body ? { body: JSON.stringify(body) } : {}) }); };
    return { w, svc, a: app(a), b: app(b), later: (m: number) => { w.at += m * 60_000; } };
  };
  type List = { watches: { id: string; active: boolean; error: string | null }[]; hits: { title: string; detail: string; seen: boolean }[] };
  const list = async (f: (m: string, p: string) => Response | Promise<Response>) => (await (await f('GET', '/v1/watches')).json()) as List;

  it('만들고, 때가 됐을 때만 확인하고, 다른 사람 것은 보거나 바꿀 수 없다', async () => {
    const { w, svc, a, b, later } = await setup();
    const { watch } = (await (await a('POST', '/v1/watches', shoes)).json()) as { watch: { id: string } };
    expect(await svc.runDue()).toBe(0);
    w.price = 80;
    later(60);
    const [x, y] = await Promise.all([svc.runDue(), svc.runDue()]);
    expect([x, y, w.calls]).toEqual([1, 1, 2]);
    expect((await list(a)).hits).toMatchObject([{ title: '신발', detail: '100원 → 80원', seen: false }]);
    expect(await list(b)).toEqual({ watches: [], hits: [] });
    expect((await b('DELETE', `/v1/watches/${watch.id}`)).status).toBe(404);
    expect((await b('POST', `/v1/watches/${watch.id}/pause`, { paused: true })).status).toBe(404);
    await b('POST', '/v1/watches/seen');
    expect((await list(a)).hits.some((h) => !h.seen)).toBe(true);
    await a('POST', '/v1/watches/seen');
    expect((await list(a)).hits.some((h) => !h.seen)).toBe(false);
    await a('POST', `/v1/watches/${watch.id}/pause`, { paused: true });
    later(600);
    expect(await svc.runDue()).toBe(0);
    await a('POST', `/v1/watches/${watch.id}/pause`, { paused: false });
    expect(await svc.runDue()).toBe(1);
    expect((await a('DELETE', `/v1/watches/${watch.id}`)).status).toBe(200);
  });

  it('중고나라는 서버가 접속하지 않고, 아이폰이 보낸 페이지로 확인한다', async () => {
    const { w, svc, a, b, later } = await setup();
    const one = { seq: 1, title: '아이패드 에어', price: 100 };
    expect((await a('POST', '/v1/watches', ipad)).status).toBe(400);
    expect((await a('POST', '/v1/watches', { ...ipad, page: { status: 403, html: '' } })).status).toBe(400);
    const made = (await (await a('POST', '/v1/watches', { ...ipad, page: { status: 200, html: joongna([one]) } })).json()) as { watch: { id: string; detail: string }; current: unknown[] };
    expect(made.watch.detail).toBe('중고나라 "아이패드 에어" · 500,000원 이하 · 케이스 제외');
    expect(made.current.length).toBe(1);
    later(600);
    expect([await svc.runDue(), w.calls]).toEqual([0, 0]);
    const page = { status: 200, html: joongna([{ seq: 2, title: '아이패드 에어 새것', price: 200 }, one]) };
    const url = `/v1/watches/${made.watch.id}/page`;
    expect((await b('POST', url, page)).status).toBe(404);
    expect((await Promise.all([a('POST', url, page), a('POST', url, page)])).map((r) => r.status)).toEqual([200, 200]);
    expect((await list(a)).hits.filter((h) => !h.seen).map((h) => h.title)).toEqual(['아이패드 에어 새것']);
    await a('POST', url, { status: 403, html: '' });
    expect((await list(a)).watches).toMatchObject([{ active: true, error: '사이트가 자동 확인을 막고 있어요' }]);
  });

  it('읽을 수 없는 곳은 만들지 않고, 계속 실패하면 멈추고 알린다', async () => {
    const { w, svc, a, later } = await setup();
    w.fail = '이 사이트는 자동 확인을 허용하지 않아요';
    const r = await a('POST', '/v1/watches', shoes);
    expect([r.status, ((await r.json()) as { error: { message: string } }).error.message]).toEqual([400, w.fail]);
    w.fail = '';
    await a('POST', '/v1/watches', shoes);
    w.fail = '사이트가 자동 확인을 막고 있어요';
    for (let i = 0; i < 8; i++) { later(60); await svc.runDue(); }
    expect(w.calls).toBe(2 + 6);
    expect(await list(a)).toMatchObject({ watches: [{ active: false, error: w.fail }], hits: [{ title: '신발 확인을 멈췄어요', seen: false }] });
  });

  it('점검은 1시간에 한 번만 실제로 확인한다', async () => {
    const { w, svc, later } = await setup();
    expect([await svc.probe(), await svc.probe(), w.calls]).toEqual([{ ok: true }, { ok: true }, 1]);
    w.fail = '막힘'; later(61);
    expect(await svc.probe()).toEqual({ ok: false, error: '막힘' });
  });

  it('개수 제한은 동시에 만들어도 지켜진다', async () => {
    const { a } = await setup();
    const rs = await Promise.all(Array.from({ length: MAX_WATCHES + 4 }, () => a('POST', '/v1/watches', shoes)));
    expect(rs.filter((r) => r.status === 200).length).toBe(MAX_WATCHES);
    expect((await a('POST', '/v1/watches', shoes)).status).toBe(409);
  });
});

describe('AI 도구', () => {
  const run = (name: string, i: unknown) => WATCH_TOOLS.find((t) => t.name === name)!.run(i);
  it('감시 카드의 조건은 그대로 서버가 받을 수 있다', async () => {
    const r = await run('propose_watch', { kind: 'joongna', title: '아이패드', keyword: '아이패드 에어', max_price: 500000 });
    expect(r.action?.kind === 'watch' && WatchInput.safeParse(r.action.spec).success).toBe(true);
    expect((await run('propose_watch', { kind: 'price', title: 'x', url: 'http://10.0.0.1' })).isError).toBe(true);
  });
  it('화면 주소는 정해진 목록에서만 나온다', async () => {
    for (const id of Object.keys(GUIDES) as Guide[]) expect(new URL(guideUrl(id, '1234567890')!).protocol).toBe('https:');
    expect(guideUrl('cj', '1234-5678-9012')).toContain('wblNo=123456789012');
    expect(guideUrl('cj', '내 택배')).toBeNull();
    expect((await run('open_screen', { screen: 'cj', title: 't', steps: [] })).isError).toBe(true);
    expect((await run('open_screen', { screen: 'gov24', title: '주민등록등본', steps: ['가'.repeat(300)] })).action).toMatchObject({ url: expect.stringContaining(encodeURIComponent('주민등록등본')), steps: ['가'.repeat(120)] });
    expect((await run('propose_watch', { kind: 'joongna', title: '당근 자전거', keyword: '자전거' })).isError).toBe(true);
    expect((await run('open_screen', { screen: 'korail', title: '예약대기', steps: ['a'] })).action).toEqual({ kind: 'open_link', title: '예약대기', name: '코레일', url: GUIDES.korail.url, steps: ['a'] });
  });
  it('반복 알림', async () => {
    expect((await run('propose_routine', { title: '출석체크', time: '09:00', days: [7, 1, 2, 3, 4, 5, 6] })).action).toEqual({ kind: 'routine', title: '출석체크', time: '09:00', days: [] });
    expect((await run('propose_routine', { title: '출석체크', time: '9시' })).isError).toBe(true);
    expect((await run('propose_routine', { title: '쿠폰', time: '09:57', url: 'javascript:alert(1)' })).isError).toBe(true);
  });
});

describe('맥 비서 카드', () => {
  it('연결됐으면 예약·기차까지, 아니면 음식 주문만 맡고 결과를 지어내지 않는다', async () => {
    const on = macTool(true), off = macTool(false);
    expect(on.description).toContain('KTX');
    expect(off.description).not.toContain('KTX');
    const r = await on.run({ title: '치킨 주문', request: '근처 평점 좋은 치킨집에서 후라이드 한 마리' });
    expect(r).toMatchObject({ action: { kind: 'mac_agent', title: '치킨 주문' }, result: expect.stringContaining('됐다고 말하지 않는다') });
    expect(await on.run({ title: '' })).toMatchObject({ isError: true });
  });
  it('맥이 연결돼 있으면 KTX 예매는 맥 비서로, 취소표 이야기는 예약대기 안내로 간다', async () => {
    const korail = { screen: 'korail', title: 'KTX', steps: ['a'] };
    const go = (services: string[], m: string) => screenTools(services, m).find((t) => t.name === 'open_screen')!.run(korail);
    expect(await go(['mac'], '부산 가는 KTX 끊어줘')).toMatchObject({ isError: true });
    expect(await go(['mac'], 'KTX 취소표 나오면 알려줘')).toMatchObject({ action: { kind: 'open_link' } });
    expect(await go(['mac_off'], '부산 가는 KTX 끊어줘')).toMatchObject({ action: { kind: 'open_link' } });
    expect(screenTools([], '치킨').some((t) => t.name === 'ask_mac')).toBe(false);
  });
});
