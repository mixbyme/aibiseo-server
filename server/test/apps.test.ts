import { beforeEach, describe, expect, it } from 'vitest';
import { AppService } from '../src/apps/service.js';
import { appBuilderTool } from '../src/apps/routes.js';
import { PriceBook } from '../src/ai/pricing.js';
import { AiRouter, defaultRoutes } from '../src/ai/router.js';
import type { ChatRequest, ModelSpec, Provider, StreamEvent } from '../src/ai/types.js';
import { makeTestDb } from './helpers.js';

const HTML = (title: string) => `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${title}</title></head><body><h1>${title}</h1><script>aibiseo.load().then(d=>d)</script>${' '.repeat(200)}</body></html>`;

class Builder implements Provider {
  readonly name = 'anthropic' as const;
  reqs: ChatRequest[] = [];
  replies: string[] = [];
  async *stream(spec: ModelSpec, req: ChatRequest): AsyncIterable<StreamEvent> {
    this.reqs.push(req);
    yield { type: 'text', text: this.replies.shift() ?? '' };
    yield { type: 'done', stopReason: 'end', model: spec.model, usage: { inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 } };
  }
}

const until = async (fn: () => Promise<boolean>) => {
  for (let i = 0; i < 100; i++) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('timeout');
};

describe('내 기능(말하면 AI 가 만드는 미니 앱)', () => {
  let t: Awaited<ReturnType<typeof makeTestDb>>;
  let ai: Builder;
  let apps: AppService;
  let a: string;
  let b: string;

  beforeEach(async () => {
    t = await makeTestDb();
    ai = new Builder();
    apps = new AppService({ db: t.db, router: new AiRouter({ anthropic: ai }, defaultRoutes()), prices: new PriceBook(), log: () => {} });
    apps.retryDelayMs = 1;
    a = await t.addUser();
    b = await t.addUser();
  });

  it('만들기 → 고치기 → 되돌리기, 데이터 저장, 다른 사용자는 못 봄', async () => {
    ai.replies.push('여기 있어요\n```html\n' + HTML('가계부') + '\n```');
    const app = await apps.create(a, { name: '가계부', icon: '💰', request: '지출 기록하는 가계부' });
    expect(app.status).toBe('building');
    await until(async () => (await apps.get(a, app.id))?.status === 'ready');
    expect(await apps.html(a, app.id)).toContain('<h1>가계부</h1>');
    expect(ai.reqs[0]!.messages[0]!.content).toContain('지출 기록하는 가계부');

    ai.replies.push(HTML('가계부 v2'));
    await apps.edit(a, app.id, '월별 합계 추가');
    await until(async () => (await apps.get(a, app.id))?.version === 2);
    expect(ai.reqs[1]!.messages[0]!.content).toContain('<h1>가계부</h1>'); // 지금 코드를 주고 고치게 한다
    expect(await apps.html(a, app.id)).toContain('가계부 v2');

    const restored = await apps.restore(a, app.id, 1);
    expect(restored.version).toBe(3);
    expect(await apps.html(a, app.id)).toContain('<h1>가계부</h1>');
    expect((await apps.versions(a, app.id)).map((v) => v.version)).toEqual([3, 2, 1]);

    await apps.save(a, app.id, { items: [{ amount: 3000 }] });
    expect(await apps.load(a, app.id)).toEqual({ items: [{ amount: 3000 }] });

    expect(await apps.list(b)).toEqual([]);
    expect(await apps.html(b, app.id)).toBeNull();
    await expect(apps.load(b, app.id)).rejects.toThrow();
    expect(await apps.remove(b, app.id)).toBe(false);
    expect(await apps.remove(a, app.id)).toBe(true);
  });

  it('AI 가 HTML 을 못 만들면 오류로 표시하고, 고치기 실패면 이전 버전을 유지한다', async () => {
    ai.replies.push('죄송해요', '역시 못 해요', '못 해요', '못 해요');
    const app = await apps.create(a, { name: '실패', request: '뭔가' });
    await until(async () => (await apps.get(a, app.id))?.status === 'error');

    ai.replies.push(HTML('좋아요'));
    const ok = await apps.create(a, { name: '메모', request: '메모장' });
    await until(async () => (await apps.get(a, ok.id))?.status === 'ready');
    ai.replies.push('못 해요', '못 해요', '못 해요', '못 해요');
    await apps.edit(a, ok.id, '이상한 요청');
    await until(async () => Boolean((await apps.get(a, ok.id))?.error));
    const after = await apps.get(a, ok.id);
    expect(after?.status).toBe('ready');
    expect(after?.version).toBe(1);
  });

  it('채팅 도구가 기능 카드를 만든다', async () => {
    ai.replies.push(HTML('물 마시기'));
    const tool = appBuilderTool(apps, a);
    const r = await tool.run({ name: '물 마시기', icon: '💧', request: '하루 물 마신 잔 수 기록' });
    expect(r.action).toMatchObject({ kind: 'app', name: '물 마시기', icon: '💧', edit: false });
    expect(r.result).toContain('만들기 시작');
  });
});
