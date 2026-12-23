import { z } from 'zod';
import type { Db, Query } from '../db.js';
import { pageBody, PageError, pageFetcher, safeUrl, type PageFetcher } from './fetch.js';
import { parseJoongna, parsePrice, squash, visibleText, type Listing } from './parse.js';

/** 사용자 한 명이 켤 수 있는 감시 수 */
export const MAX_WATCHES = 10;
export const EVERY_MIN = 55;
const MAX_FAILS = 6;

const Price = z.number().int().min(0).max(1_000_000_000);
const Url = z.string().trim().max(1500).refine((s) => { try { safeUrl(s); return true; } catch { return false; } }, 'https 로 시작하는 웹 주소가 필요하다');
const Title = z.string().trim().min(1).max(60);
export const WatchInput = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('joongna'), title: Title, keyword: z.string().trim().min(2).max(40), minPrice: Price.optional(), maxPrice: Price.optional(), exclude: z.array(z.string().trim().min(1).max(20)).max(10).optional() }),
  z.object({ kind: z.literal('price'), title: Title, url: Url, target: Price.optional() }),
  z.object({ kind: z.literal('text'), title: Title, url: Url, text: z.string().trim().min(1).max(60), when: z.enum(['appears', 'disappears']) }),
]);
export type WatchSpec = z.infer<typeof WatchInput>;

export interface State { maxSeq?: number; price?: number; hit?: boolean; present?: boolean }
interface Row { id: string; user_id: string; kind: WatchSpec['kind']; title: string; params: Record<string, unknown>; state: State; status: 'active' | 'paused'; error: string | null; fails: number; checked_at: Date | string | null; created_at: Date | string }
interface HitRow { id: string; watch_id: string; title: string; detail: string; url: string; seen: boolean; created_at: Date | string }
export interface Hit { title: string; detail: string; url: string }

/**
 * 중고나라는 클라우드 서버의 접속을 막는다(2026-12-23 확인). 우회하지 않고, 사용자의 아이폰이 자기 인터넷으로
 * 검색 페이지를 읽어 보내면 서버는 조건에 맞는 새 매물만 골라 준다. 나머지 종류는 서버가 직접 확인한다.
 */
export const PageInput = z.object({ status: z.number().int().min(0).max(599), html: z.string().max(3_000_000) });
export type PhonePage = z.infer<typeof PageInput>;

export class WatchError extends Error {
  constructor(readonly status: 400 | 404 | 409, readonly code: string, message: string) { super(message); }
}

const won = (n: number) => `${n.toLocaleString('ko-KR')}원`;
const cut = (s: string, n: number) => [...s.replace(/\s+/g, ' ').trim()].slice(0, n).join('');
const iso = (d: Date | string | null) => (d ? new Date(d).toISOString() : null);

export const joongnaUrl = (keyword: string) => `https://web.joongna.com/search/${encodeURIComponent(keyword)}?sort=RECENT_SORT`;

export function matches(spec: Extract<WatchSpec, { kind: 'joongna' }>, l: Listing): boolean {
  const t = squash(l.title);
  return (
    l.onSale &&
    spec.keyword.split(/\s+/).every((w) => t.includes(squash(w))) &&
    !(spec.exclude ?? []).some((w) => t.includes(squash(w))) &&
    l.price >= (spec.minPrice ?? 0) &&
    l.price <= (spec.maxPrice ?? Infinity)
  );
}

/** 한 번 확인한다. 처음(state 가 비어 있을 때)은 기준만 잡고, 지금 맞는 것은 current 로 알려 준다. */
export async function check(spec: WatchSpec, state: State, fetchPage: PageFetcher): Promise<{ state: State; hits: Hit[]; current: Hit[] }> {
  if (spec.kind === 'joongna') {
    const list = parseJoongna(await fetchPage(joongnaUrl(spec.keyword)));
    if (!list) throw new PageError('중고나라 화면이 바뀌어 매물을 읽지 못했어요');
    const ok = list.filter((l) => matches(spec, l)).sort((a, b) => b.seq - a.seq);
    const toHit = (l: Listing): Hit => ({ title: cut(l.title, 120), detail: cut([won(l.price), l.place].filter(Boolean).join(' · '), 200), url: `https://web.joongna.com/product/${l.seq}` });
    const maxSeq = list.reduce((m, l) => Math.max(m, l.seq), state.maxSeq ?? 0);
    const first = state.maxSeq === undefined;
    return { state: { maxSeq }, hits: first ? [] : ok.filter((l) => l.seq > state.maxSeq!).slice(0, 10).map(toHit), current: first ? ok.slice(0, 5).map(toHit) : [] };
  }
  const html = await fetchPage(spec.url);
  if (spec.kind === 'price') {
    const price = parsePrice(html);
    if (price === null) throw new PageError('이 페이지에서는 가격을 읽을 수 없어요');
    const under = spec.target !== undefined && price <= spec.target;
    const first = state.price === undefined;
    const hit = spec.target !== undefined ? under && !state.hit : !first && price < state.price!;
    const h: Hit = { title: spec.title, detail: first || price === state.price ? `지금 ${won(price)}` : `${won(state.price!)} → ${won(price)}`, url: spec.url };
    return { state: { price, hit: under }, hits: !first && hit ? [h] : [], current: first && hit ? [h] : [] };
  }
  const present = squash(visibleText(html)).includes(squash(spec.text));
  const want = spec.when === 'appears';
  const h: Hit = { title: spec.title, detail: want ? `"${spec.text}" 글자가 나타났어요` : `"${spec.text}" 글자가 사라졌어요`, url: spec.url };
  const first = state.present === undefined;
  return { state: { present }, hits: !first && present === want && state.present !== want ? [h] : [], current: first && present === want ? [h] : [] };
}

export class WatchService {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<number> | null = null;
  /** 다음에 확인할 것이 생기는 때. 그전에는 DB 를 깨우지 않는다(무료 DB 사용 시간을 아낀다). */
  private nextDue = 0;

  constructor(private o: { db: Db; fetchPage?: PageFetcher; now?: () => Date; log?: (m: string, e?: unknown) => void }) {
    this.o.fetchPage ??= pageFetcher();
  }
  private now = () => this.o.now?.() ?? new Date();

  start() {
    if (this.timer) return;
    const tick = () => {
      if (this.now().getTime() < this.nextDue) return;
      void this.runDue().catch((e) => this.o.log?.('감시 확인 실패', e));
    };
    this.timer = setInterval(tick, 60_000);
    this.timer.unref?.();
    tick();
  }
  stop() { if (this.timer) clearInterval(this.timer); this.timer = null; }

  private probed: { at: number; result: Promise<{ ok: boolean; error?: string }> } | null = null;
  /** 이 서버에서 상품 가격을 읽을 수 있는지 점검(로그인 없이 볼 수 있어 1시간에 한 번만 실제로 확인한다) */
  probe() {
    const at = this.now().getTime();
    if (!this.probed || at - this.probed.at > 3600_000)
      this.probed = { at, result: check({ kind: 'price', title: '점검', url: 'https://www.apple.com/kr/shop/buy-airpods/airpods-pro-3' }, {}, this.o.fetchPage!).then(() => ({ ok: true }), (e) => ({ ok: false, error: e instanceof PageError ? e.message : '확인하지 못했어요' })) };
    return this.probed.result;
  }

  async list(userId: string) {
    return this.o.db.asUser(userId, async (q) => {
      const w = await q<Row>('select * from public.watches order by created_at desc');
      const h = await q<HitRow>('select * from public.watch_hits order by created_at desc, id limit 60');
      return { watches: w.map(view), hits: h.map((x) => ({ id: x.id, watchId: x.watch_id, title: x.title, detail: x.detail, url: x.url, seen: x.seen, at: iso(x.created_at) })) };
    });
  }

  /** 만들면서 바로 한 번 확인한다. 읽을 수 없는 곳이면 저장하지 않고 이유를 알려 준다. */
  async create(userId: string, spec: WatchSpec, page?: PhonePage) {
    if (spec.kind === 'joongna' && !page) throw new WatchError(400, 'page_needed', '중고나라는 아이폰에서 확인해요. 토독을 최신 버전으로 바꿔 주세요.');
    const full = () => new WatchError(409, 'too_many', `감시는 ${MAX_WATCHES}개까지 켤 수 있어요. 안 쓰는 것을 지워 주세요.`);
    const count = () => this.o.db.asUser(userId, async (q) => (await q<{ n: number }>('select count(*)::int as n from public.watches'))[0]!.n);
    if ((await count()) >= MAX_WATCHES) throw full();
    let r;
    try {
      r = await check(spec, {}, page ? async () => pageBody(page.status, page.html) : this.o.fetchPage!);
    } catch (e) {
      if (e instanceof PageError) throw new WatchError(400, 'cannot_read', e.message);
      throw e;
    }
    const { kind, title, ...params } = spec;
    const next = new Date(this.now().getTime() + EVERY_MIN * 60_000);
    const row = await this.o.db.asService(async (q) => {
      await q('select pg_advisory_xact_lock(hashtext($1))', [`watch:${userId}`]);
      const [n] = await q<{ n: number }>('select count(*)::int as n from public.watches where user_id = $1', [userId]);
      if (n!.n >= MAX_WATCHES) throw full();
      const [w] = await q<Row>('insert into public.watches (user_id, kind, title, params, state, checked_at, next_check_at) values ($1,$2,$3,$4::jsonb,$5::jsonb,$6,$7) returning *', [userId, kind, title, JSON.stringify(params), JSON.stringify(r.state), this.now().toISOString(), next.toISOString()]);
      await addHits(q, w!, r.current, true);
      return w!;
    });
    this.nextDue = Math.min(this.nextDue, next.getTime());
    return { watch: view(row), current: r.current };
  }

  async setPaused(userId: string, id: string, paused: boolean) {
    const rows = await this.o.db.asUser(userId, (q) => q<Row>("update public.watches set status = $2, fails = 0, error = null, next_check_at = $3 where id = $1 returning *", [id, paused ? 'paused' : 'active', this.now().toISOString()]));
    if (!rows[0]) throw new WatchError(404, 'not_found', '감시를 찾을 수 없어요');
    if (!paused) this.nextDue = 0;
    return view(rows[0]);
  }
  async remove(userId: string, id: string) {
    const rows = await this.o.db.asUser(userId, (q) => q('delete from public.watches where id = $1 returning id', [id]));
    if (!rows[0]) throw new WatchError(404, 'not_found', '감시를 찾을 수 없어요');
  }
  async markSeen(userId: string) {
    await this.o.db.asUser(userId, (q) => q('update public.watch_hits set seen = true where not seen'));
  }

  /** 아이폰이 읽어 온 중고나라 페이지로 확인한다. 같은 감시를 동시에 보내도 차례로 처리한다. */
  async submit(userId: string, id: string, page: PhonePage) {
    const found = await this.o.db.asService(async (q) => {
      const [w] = await q<Row>("select * from public.watches where id = $1 and user_id = $2 and kind = 'joongna' and status = 'active' for update", [id, userId]);
      if (w) await this.save(q, w, await this.look(w, async () => pageBody(page.status, page.html)));
      return Boolean(w);
    });
    if (!found) throw new WatchError(404, 'not_found', '감시를 찾을 수 없어요');
  }

  /** 확인할 때가 된 것을 모두 확인한다. 동시에 두 번 돌지 않는다. */
  runDue(): Promise<number> {
    return (this.running ??= this.run().finally(() => { this.running = null; }));
  }
  private async run(): Promise<number> {
    let done = 0;
    for (let i = 0; i < 20; i++) {
      const now = this.now();
      const rows = await this.o.db.asService((q) =>
        q<Row>(
          `update public.watches set next_check_at = $2 where id in
             (select id from public.watches where status = 'active' and kind <> 'joongna' and next_check_at <= $1 order by next_check_at limit 10 for update skip locked) returning *`,
          [now.toISOString(), new Date(now.getTime() + EVERY_MIN * 60_000).toISOString()],
        ),
      );
      if (!rows.length) break;
      // 같은 사이트를 한꺼번에 두드리지 않게 차례로
      for (const w of rows) {
        await this.look(w, this.o.fetchPage!).then((r) => this.o.db.asService((q) => this.save(q, w, r))).catch((e) => this.o.log?.('감시 확인 실패', e));
        done++;
      }
    }
    const [n] = await this.o.db.asService((q) => q<{ at: Date | string | null }>("select min(next_check_at) as at from public.watches where status = 'active' and kind <> 'joongna'"));
    this.nextDue = n?.at ? new Date(n.at).getTime() : this.now().getTime() + 6 * 3600_000;
    return done;
  }

  /** 확인 결과, 또는 못 읽은 이유 */
  private async look(w: Row, fetchPage: PageFetcher): Promise<Awaited<ReturnType<typeof check>> | string> {
    const spec = WatchInput.safeParse({ kind: w.kind, title: w.title, ...w.params });
    if (!spec.success) return '감시 조건을 읽지 못했어요';
    try { return await check(spec.data, w.state, fetchPage); } catch (e) {
      if (e instanceof PageError) return e.message;
      this.o.log?.('감시 확인 오류', e);
      return '확인하지 못했어요';
    }
  }

  private async save(q: Query, w: Row, r: Awaited<ReturnType<typeof check>> | string) {
    if (typeof r !== 'string') {
      const ok = await q('update public.watches set state = $2::jsonb, checked_at = $3, fails = 0, error = null where id = $1 returning id', [w.id, JSON.stringify(r.state), this.now().toISOString()]);
      if (ok.length) await addHits(q, w, r.hits, false);
      return;
    }
    const stop = w.fails + 1 >= MAX_FAILS;
    const ok = await q("update public.watches set fails = fails + 1, error = $2, status = case when $3::boolean then 'paused' else status end where id = $1 returning id", [w.id, r, stop]);
    if (stop && ok.length) await addHits(q, w, [{ title: cut(`${w.title} 확인을 멈췄어요`, 120), detail: r, url: link(w) }], false);
  }
}

const link = (w: Row) => (w.kind === 'joongna' ? joongnaUrl(String(w.params.keyword)) : String(w.params.url));

async function addHits(q: Query, w: Row, hits: Hit[], seen: boolean) {
  for (const h of hits) await q('insert into public.watch_hits (watch_id, user_id, title, detail, url, seen) values ($1,$2,$3,$4,$5,$6)', [w.id, w.user_id, h.title, h.detail, h.url, seen]);
}

function view(w: Row) {
  const p = w.params as { minPrice?: number; maxPrice?: number; target?: number; keyword?: string; text?: string; when?: string; exclude?: string[] };
  return { id: w.id, kind: w.kind, title: w.title, detail: describe({ kind: w.kind, ...p }), url: link(w), active: w.status === 'active', error: w.error, checkedAt: iso(w.checked_at), ...(w.state.price ? { price: w.state.price } : {}) };
}

export function describe(p: { kind: string; keyword?: string; minPrice?: number; maxPrice?: number; exclude?: string[]; target?: number; text?: string; when?: string }): string {
  if (p.kind === 'joongna') {
    const range = p.minPrice && p.maxPrice ? `${won(p.minPrice)}~${won(p.maxPrice)}` : p.maxPrice ? `${won(p.maxPrice)} 이하` : p.minPrice ? `${won(p.minPrice)} 이상` : '';
    return [`중고나라 "${p.keyword}"`, range, p.exclude?.length ? `${p.exclude.join(', ')} 제외` : ''].filter(Boolean).join(' · ');
  }
  if (p.kind === 'price') return p.target ? `${won(p.target)} 이하가 되면` : '가격이 내려가면';
  return `"${p.text}" 글자가 ${p.when === 'appears' ? '나타나면' : '사라지면'}`;
}
