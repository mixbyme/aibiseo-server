import { Hono } from 'hono';
import { beforeEach, describe, expect, it } from 'vitest';
import { PriceBook } from '../src/ai/pricing.js';
import { AiRouter, defaultRoutes } from '../src/ai/router.js';
import type { ChatRequest, ModelSpec, Provider, StreamEvent } from '../src/ai/types.js';
import { CAPABILITIES, KNOWN_APPS } from '../src/phone/capabilities.js';
import { plannerPrompt, toPlan } from '../src/phone/planner.js';
import { kakaoSearch, phoneRoutes } from '../src/phone/routes.js';
import { makeTestDb } from './helpers.js';

class Planner implements Provider {
  readonly name = 'anthropic' as const;
  reqs: ChatRequest[] = [];
  reply = '';
  async *stream(spec: ModelSpec, req: ChatRequest): AsyncIterable<StreamEvent> {
    this.reqs.push(req);
    yield { type: 'text', text: this.reply };
    yield { type: 'done', stopReason: 'end', model: spec.model, usage: { inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 } };
  }
}

const KAKAO_MAP_PLAN = JSON.stringify({
  title: '강남역 위치 공유',
  reply: '강남역 2번 출구를 찾아 카카오맵에 보여 드리고, 공유는 승인 후 할게요.',
  steps: [
    { cap: 'place.search', title: '강남역 2번 출구 찾기', params: { query: '강남역 2번 출구' } },
    { cap: 'kakaomap.show', title: '카카오맵에 표시', params: { place: '$1' } },
    { cap: 'share.location', title: '위치 공유', params: { place: '$1', message: '여기서 만나요' } },
    { cap: 'made.up', title: '없는 기능', params: {} },
  ],
});

describe('폰 조작: 기능 표와 계획', () => {
  it('모든 기능은 iOS·Android 지원 여부와 검증 방법이 있고, 지원 안 하면 이유가 있다', () => {
    const ids = new Set<string>();
    for (const c of CAPABILITIES) {
      expect(ids.has(c.id)).toBe(false);
      ids.add(c.id);
      for (const p of [c.ios, c.android]) {
        if (p.support === 'no') expect(p.reason, c.id).toBeTruthy();
      }
      if (c.alternative) expect(ids.has(c.alternative) || CAPABILITIES.some((x) => x.id === c.alternative)).toBe(true);
    }
    // 메시지 발송·전화·공유·저장은 승인 필요
    for (const id of ['phone.dial', 'sms.compose', 'kakaotalk.share', 'share.location', 'calendar.add']) {
      expect(CAPABILITIES.find((c) => c.id === id)!.approval, id).toBe(true);
    }
    expect(new Set(KNOWN_APPS.map((a) => a.id)).size).toBe(KNOWN_APPS.length);
  });

  it('모델 출력을 검증한다: 모르는 기능은 버리고, 플랫폼별 지원 여부를 붙인다', () => {
    const plan = toPlan('계획입니다\n```json\n' + KAKAO_MAP_PLAN + '\n```', 'ios')!;
    expect(plan.steps.map((s) => s.cap)).toEqual(['place.search', 'kakaomap.show', 'share.location']);
    expect(plan.steps.map((s) => s.index)).toEqual([1, 2, 3]);
    expect(plan.steps[2]!.approval).toBe(true);
    expect(plan.steps[2]!.verify).toBe('system');
    expect(plan.steps.every((s) => s.status === 'ready')).toBe(true);

    const android = toPlan(KAKAO_MAP_PLAN, 'android')!;
    expect(android.steps[2]!.verify).toBe('opened'); // Android 공유는 보냄 여부를 확인할 수 없다

    const reminder = toPlan(JSON.stringify({ steps: [{ cap: 'reminder.add', params: { title: '우유' } }] }), 'android')!;
    expect(reminder.steps[0]!.status).toBe('unsupported');
    expect(reminder.steps[0]!.reason).toContain('Android');
    expect(reminder.steps[0]!.alternative).toContain('calendar.add');

    expect(toPlan('모르겠어요', 'ios')).toBeNull();
    expect(toPlan(JSON.stringify({ steps: [{ cap: 'nope' }] }), 'ios')).toBeNull();
  });

  it('계획 프롬프트는 이 기기에서 안 되는 기능을 표시한다', () => {
    const p = plannerPrompt('android', new Date('2026-12-20T03:00:00Z'));
    expect(p).toMatch(/reminder\.add \(미리알림\(할 일\) 추가\) \[이 기기에서 지원 안 됨\]/);
    expect(plannerPrompt('ios', new Date())).not.toMatch(/reminder\.add[^\n]*지원 안 됨/);
  });
});

describe('폰 조작 API', () => {
  let t: Awaited<ReturnType<typeof makeTestDb>>;
  let ai: Planner;
  let user: string;
  let app: Hono<{ Variables: { userId: string } }>;
  let kakaoCalls: string[];

  beforeEach(async () => {
    t = await makeTestDb();
    ai = new Planner();
    user = await t.addUser();
    kakaoCalls = [];
    const router = new AiRouter({ anthropic: ai }, defaultRoutes());
    app = new Hono();
    app.use('*', async (c, next) => {
      c.set('userId', user);
      await next();
    });
    phoneRoutes(app, {
      db: t.db,
      prices: new PriceBook(),
      routerFor: async () => ({ router, ownKey: false }),
      kakaoRestKey: 'test-kakao',
      fetchImpl: (async (url: string, init?: RequestInit) => {
        kakaoCalls.push(`${url} ${(init?.headers as Record<string, string>).Authorization}`);
        const docs = String(url).includes('keyword')
          ? [{ id: '123', place_name: '강남역 2호선 2번출구', road_address_name: '서울 강남구 강남대로 396', x: '127.0276', y: '37.4979' }]
          : [];
        return Response.json({ documents: docs });
      }) as typeof fetch,
      log: () => {},
    });
  });

  it('명령을 단계로 나눠 돌려준다', async () => {
    ai.reply = KAKAO_MAP_PLAN;
    const res = await app.request('/v1/phone/plan', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: '카카오맵에서 강남역 2번 출구를 찾아서 위치를 공유해 줘', platform: 'ios' }) });
    expect(res.status).toBe(200);
    const { plan } = (await res.json()) as { plan: { title: string; steps: Array<{ cap: string }> } };
    expect(plan.title).toBe('강남역 위치 공유');
    expect(plan.steps).toHaveLength(3);
    expect(ai.reqs[0]!.system).toContain('iPhone');
    expect(ai.reqs[0]!.messages[0]!.content).toContain('강남역 2번 출구');

    ai.reply = '죄송해요';
    const bad = await app.request('/v1/phone/plan', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: '음', platform: 'ios' }) });
    expect(bad.status).toBe(502);
    expect((await app.request('/v1/phone/plan', { method: 'POST', body: JSON.stringify({ text: 'x', platform: 'windows' }) })).status).toBe(400);
  });

  it('기능 표와 카카오 장소 검색', async () => {
    const caps = (await (await app.request('/v1/phone/capabilities?platform=android')).json()) as { capabilities: Array<{ id: string; here: { support: string } }>; kakaoLocal: boolean };
    expect(caps.kakaoLocal).toBe(true);
    expect(caps.capabilities.find((c) => c.id === 'screen.control')!.here.support).toBe('no');

    const r = (await (await app.request('/v1/phone/places?query=강남역%202번%20출구&lat=37.5&lng=127.0')).json()) as { places: Array<{ name: string; lat: string; kakao_id: string }> };
    expect(r.places[0]).toMatchObject({ name: '강남역 2호선 2번출구', lat: '37.4979', kakao_id: '123' });
    expect(kakaoCalls[0]).toContain('x=127&y=37.5');
    expect(kakaoCalls[0]).toContain('KakaoAK test-kakao');
  });

  it('키워드 결과가 없으면 주소로 찾는다', async () => {
    const seen: string[] = [];
    const f = (async (url: string) => {
      seen.push(String(url));
      return Response.json({ documents: String(url).includes('address') ? [{ address_name: '서울 중구 세종대로 110', x: '126.97', y: '37.56' }] : [] });
    }) as typeof fetch;
    const out = await kakaoSearch('k', '세종대로 110', null, f);
    expect(seen).toHaveLength(2);
    expect(out[0]).toMatchObject({ address: '서울 중구 세종대로 110', lat: '37.56' });
  });
});
