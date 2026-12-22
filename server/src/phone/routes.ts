import { readFileSync } from 'node:fs';
import type { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import type { PriceBook } from '../ai/pricing.js';
import type { AiRouter } from '../ai/router.js';
import { ZERO_USAGE, type Usage } from '../ai/types.js';
import type { Db } from '../db.js';
import { checkQuota, planStatus, recordUsage } from '../usage.js';
import { CAPABILITIES, KNOWN_APPS, supportFor } from './capabilities.js';
import { plannerPrompt, toPlan } from './planner.js';

type Env = { Variables: { userId: string } };
let shortcutFile: Buffer | null = null;

export interface PhoneDeps {
  db: Db;
  prices: PriceBook;
  routerFor: (userId: string) => Promise<{ router: AiRouter; ownKey: boolean }>;
  /** 카카오 로컬 API REST 키(서버에만). 없으면 장소 검색은 기기(MapKit/Geocoder)가 한다. */
  kakaoRestKey?: string;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  log?: (msg: string, err?: unknown) => void;
}

const PlanBody = z.object({
  text: z.string().trim().min(1).max(1000),
  platform: z.enum(['ios', 'android']),
});
const Platform = z.enum(['ios', 'android']);

function err(status: 400 | 429 | 502 | 503, code: string, message: string): HTTPException {
  return new HTTPException(status, { res: Response.json({ error: { code, message } }, { status }) });
}

export interface KakaoPlace {
  name: string;
  address: string;
  lat: string;
  lng: string;
  kakao_id?: string;
  phone?: string;
}

/** 카카오 로컬 API: 키워드 → 없으면 주소 검색. 좌표가 있으면 가까운 순. */
export async function kakaoSearch(key: string, query: string, near: { lat: number; lng: number } | null, f: typeof fetch = fetch): Promise<KakaoPlace[]> {
  const headers = { Authorization: `KakaoAK ${key}` };
  const q = new URLSearchParams({ query, size: '5' });
  if (near) {
    q.set('x', String(near.lng));
    q.set('y', String(near.lat));
    q.set('sort', 'accuracy');
  }
  const kw = await f(`https://dapi.kakao.com/v2/local/search/keyword.json?${q}`, { headers });
  if (!kw.ok) throw new Error(`kakao ${kw.status}`);
  const docs = ((await kw.json()) as { documents?: Array<Record<string, string>> }).documents ?? [];
  if (docs.length) {
    return docs.map((d) => ({
      name: d.place_name ?? query,
      address: d.road_address_name || d.address_name || '',
      lat: d.y ?? '',
      lng: d.x ?? '',
      kakao_id: d.id,
      ...(d.phone ? { phone: d.phone } : {}),
    }));
  }
  const ad = await f(`https://dapi.kakao.com/v2/local/search/address.json?${new URLSearchParams({ query, size: '5' })}`, { headers });
  if (!ad.ok) throw new Error(`kakao ${ad.status}`);
  const adocs = ((await ad.json()) as { documents?: Array<Record<string, string>> }).documents ?? [];
  return adocs.map((d) => ({ name: d.address_name ?? query, address: d.address_name ?? '', lat: d.y ?? '', lng: d.x ?? '' }));
}

export function phoneRoutes(app: Hono<Env>, deps: PhoneDeps) {
  const log = deps.log ?? ((m, e) => console.error(m, e ?? ''));
  const now = deps.now ?? (() => new Date());

  /** 단축어 'AI비서 보내기'(서명된 파일, 개인정보 없음). 사파리에서 열면 단축어 앱이 추가 화면을 띄운다. */
  app.get('/phone/shortcut/AIBiseo-send.shortcut', (c) => {
    shortcutFile ??= readFileSync(new URL('../../assets/AIBiseo-send.shortcut', import.meta.url));
    return c.body(new Uint8Array(shortcutFile), 200, {
      'content-type': 'application/octet-stream',
      'content-disposition': `attachment; filename="AIBiseo-send.shortcut"; filename*=UTF-8''${encodeURIComponent('AI비서 보내기')}.shortcut`,
      'cache-control': 'no-store',
    });
  });

  /** 기능 호환성 표(플랫폼별 실제 지원 여부) */
  app.get('/v1/phone/capabilities', (c) => {
    const p = Platform.safeParse(c.req.query('platform'));
    return c.json({
      capabilities: CAPABILITIES.map((x) => ({
        id: x.id,
        name: x.name,
        permissions: x.permissions,
        sdk: x.sdk,
        officialApi: x.officialApi,
        approval: x.approval,
        alternative: x.alternative ?? null,
        ios: x.ios,
        android: x.android,
        ...(p.success ? { here: supportFor(x, p.data) } : {}),
      })),
      apps: KNOWN_APPS,
      kakaoLocal: Boolean(deps.kakaoRestKey),
    });
  });

  /** 장소 검색(카카오 로컬 API). 키가 없으면 503 → 기기가 자체 검색 */
  app.get('/v1/phone/places', async (c) => {
    const query = (c.req.query('query') ?? '').trim().slice(0, 100);
    if (!query) throw err(400, 'bad_request', '검색어가 필요해요');
    if (!deps.kakaoRestKey) throw err(503, 'kakao_not_configured', '카카오 장소 검색 키가 서버에 없어요');
    const lat = Number(c.req.query('lat'));
    const lng = Number(c.req.query('lng'));
    const near = Number.isFinite(lat) && Number.isFinite(lng) && lat && lng ? { lat, lng } : null;
    try {
      return c.json({ places: await kakaoSearch(deps.kakaoRestKey, query, near, deps.fetchImpl) });
    } catch (e) {
      log('카카오 장소 검색 실패', e);
      throw err(502, 'kakao_failed', '카카오 장소 검색에 실패했어요');
    }
  });

  /** 명령 → 단계 계획(공통 작업 엔진의 '분석·분리·기능 선택·지원 확인' 부분) */
  app.post('/v1/phone/plan', async (c) => {
    const body = PlanBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) throw err(400, 'bad_request', '명령과 기기 종류가 필요해요');
    const userId = c.get('userId');
    const { router, ownKey } = await deps.routerFor(userId);
    if (!ownKey) {
      const q = checkQuota(await planStatus(deps.db, userId));
      if (!q.ok) throw err(429, q.code, q.message);
    }
    if (router.candidates('light').length === 0) throw err(503, 'no_provider', 'AI 를 쓸 수 없어요');

    const started = Date.now();
    let text = '';
    let usage: Usage = ZERO_USAGE;
    let model = '';
    let provider = '';
    let cost: number | undefined;
    const req = {
      system: plannerPrompt(body.data.platform, now()),
      messages: [{ role: 'user' as const, content: body.data.text }],
      fast: true,
    };
    try {
      for await (const { event, spec } of router.prefer('auto', { maxTokens: 1500 }).stream('light', req, new AbortController().signal)) {
        provider = spec.provider;
        model = spec.model;
        if (event.type === 'text') text += event.text;
        else if (event.type === 'done') {
          usage = event.usage;
          model = event.model;
          cost = event.costUsd;
        }
      }
    } catch (e) {
      log('폰 조작 계획 실패', e);
      throw err(502, 'ai_failed', 'AI 가 명령을 분석하지 못했어요. 잠시 후 다시 해 주세요.');
    }
    await recordUsage(deps.db, {
      userId,
      conversationId: null,
      provider: provider as never,
      model,
      tier: 'light',
      usage,
      costUsd: cost ?? deps.prices.cost(usage, model),
      latencyMs: Date.now() - started,
      status: 'ok',
    }).catch((e) => log('사용량 기록 실패', e));

    const plan = toPlan(text, body.data.platform);
    if (!plan) throw err(502, 'no_plan', '이 명령을 폰 작업으로 바꾸지 못했어요. 조금 더 구체적으로 말해 주세요.');
    return c.json({ plan });
  });
}
