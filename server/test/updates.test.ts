import { beforeEach, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { AppUpdates } from '../src/updates/service.js';
import { stripAt, teamUpdateRoutes } from '../src/updates/routes.js';
import { TeamStore } from '../src/team/store.js';
import { makeTestDb } from './helpers.js';

describe('앱 자체 업데이트(GitHub + SideStore)', () => {
  let t: Awaited<ReturnType<typeof makeTestDb>>;
  let owner: string;
  let other: string;
  let calls: { url: string; init?: RequestInit }[];
  let runs: unknown[];
  const reports: string[] = [];

  const fakeFetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
    if (url.endsWith('/dispatches')) return new Response(null, { status: 204 });
    if (url.includes('/actions/workflows/ai-update.yml/runs')) return json({ workflow_runs: runs });
    if (url.includes('/releases?')) {
      // 마지막으로 시작한 요청의 결과 릴리스(노트 끝에 요청 표시). 그 앞에는 다른 빌드가 있다.
      const req = calls.filter((c) => c.url.endsWith('/dispatches')).map((c) => JSON.parse(String(c.init!.body)).inputs.request_id).pop();
      return json([
        { tag_name: 'build-8', name: '1.0.8', body: '다른 빌드', published_at: '2026-12-20T01:00:00Z', draft: false, assets: [{ id: 98, name: 'AIBiseo.ipa', size: 1 }] },
        { tag_name: 'build-7', name: '1.0.7', body: `할 일 탭을 추가했어요.\n\n<!-- req:${req} -->`, published_at: '2026-12-20T00:00:00Z', draft: false, assets: [{ id: 99, name: 'AIBiseo.ipa', size: 2000000 }] },
      ]);
    }
    if (url.includes('/releases/assets/99')) return new Response(null, { status: 302, headers: { location: 'https://objects.example/ipa?sig=1' } });
    return json({}, 404);
  }) as typeof fetch;

  let updates: AppUpdates;
  beforeEach(async () => {
    t = await makeTestDb();
    owner = await t.addUser();
    other = await t.addUser();
    calls = [];
    runs = [];
    reports.length = 0;
    updates = new AppUpdates({
      db: t.db, repo: 'me/app', token: () => 'tok', enabled: true, sourceKey: 'k'.repeat(24), owners: [owner], bundleId: 'com.x', fetch: fakeFetch, log: () => {},
      report: async (_u, _c, text) => void reports.push(text),
    });
  });

  it('주인만 요청할 수 있고, 요청하면 GitHub 작업을 실행한다', async () => {
    await expect(updates.start(other, '할 일 탭 추가', null)).rejects.toThrow('앱 주인만');
    const r = await updates.start(owner, '할 일 탭 추가', null);
    expect(r.status).toBe('queued');
    const d = calls.find((c) => c.url.endsWith('/dispatches'))!;
    expect(JSON.parse(String(d.init!.body))).toEqual({ ref: 'main', inputs: { request: '할 일 탭 추가', request_id: r.id } });

    runs = [{ id: 5, run_number: 7, display_title: `AI 업데이트 ${r.id}`, status: 'in_progress', conclusion: null, html_url: 'https://gh/run/5' }];
    await updates.poll();
    expect((await updates.get(owner, r.id))?.status).toBe('running');

    runs = [{ id: 5, run_number: 7, display_title: `AI 업데이트 ${r.id}`, status: 'completed', conclusion: 'success', html_url: 'https://gh/run/5' }];
    await updates.poll();
    const done = await updates.get(owner, r.id);
    expect(done).toMatchObject({ status: 'success', version: '1.0.7', summary: '할 일 탭을 추가했어요.' });
    expect(reports[0]).toContain('1.0.7');
    expect(await updates.list(other)).toEqual([]);
  });

  it('실패한 작업은 실패로 보고한다', async () => {
    const r = await updates.start(owner, '이상한 요청', null);
    runs = [{ id: 6, run_number: 8, display_title: `AI 업데이트 ${r.id}`, status: 'completed', conclusion: 'failure', html_url: 'u' }];
    await updates.poll();
    expect((await updates.get(owner, r.id))?.status).toBe('failed');
    expect(reports[0]).toContain('하지 못했어요');
  });

  it('SideStore 소스와 다운로드 주소', async () => {
    expect(updates.checkSourceKey('k'.repeat(24))).toBe(true);
    expect(updates.checkSourceKey('nope')).toBe(false);
    const src = (await updates.source('https://srv/sidestore/key')) as { apps: { bundleIdentifier: string; versions: { version: string; downloadURL: string; size: number }[] }[] };
    expect(src.apps[0]!.bundleIdentifier).toBe('com.x');
    expect(src.apps[0]!.versions[0]).toMatchObject({ version: '1.0.8', downloadURL: 'https://srv/sidestore/key/ipa/98' });
    const v7 = (src.apps[0]!.versions as Array<{ version: string; downloadURL: string; size: number; localizedDescription: string }>)[1]!;
    expect(v7).toMatchObject({ version: '1.0.7', downloadURL: 'https://srv/sidestore/key/ipa/99', size: 2000000, localizedDescription: '할 일 탭을 추가했어요.' });
    expect(await updates.assetUrl('99')).toBe('https://objects.example/ipa?sig=1');
    await expect(updates.assetUrl('../x')).rejects.toThrow();
  });

  it('AI 팀에서 끝에 @ 를 붙이면 앞서 한 말까지 모아 업데이트를 시작하고, 결과를 그 채널에 남긴다', async () => {
    expect(stripAt('글씨 크게 해 줘 @')).toBe('글씨 크게 해 줘');
    const store = new TeamStore(t.db);
    const app = new Hono<{ Variables: { userId: string } }>();
    let who = owner;
    app.use('*', async (c, next) => {
      c.set('userId', who);
      await next();
    });
    teamUpdateRoutes(app, updates, store);
    const post = (body: unknown) => app.request('/v1/team/app-update', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

    who = other;
    expect((await post({ text: '탭 바 색 바꿔 줘 @' })).status).toBe(403);
    who = owner;
    expect((await post({ text: '@' })).status).toBe(400);

    const p = await store.createProject(owner, '디자인 상의', '채팅 화면 얘기');
    await store.addMessage(owner, p.id, { authorKind: 'user', content: '채팅 말풍선이 너무 작아' });
    const res = await post({ text: '말풍선 글씨를 크게 해 줘 @', projectId: p.id });
    expect(res.status).toBe(201);
    const d = calls.find((c) => c.url.endsWith('/dispatches'))!;
    const inputs = JSON.parse(String(d.init!.body)).inputs;
    expect(inputs.request).toContain('말풍선 글씨를 크게 해 줘');
    expect(inputs.request).toContain('채팅 말풍선이 너무 작아');
    expect(inputs.request).not.toContain('@');
    let msgs = await store.messages(owner, p.id);
    const card = msgs.find((m) => (m.data as { appUpdateId?: string } | null)?.appUpdateId);
    expect(card?.authorName).toBe('AI 개발자');

    runs = [{ id: 5, run_number: 7, display_title: `AI 업데이트 ${inputs.request_id}`, status: 'completed', conclusion: 'success', html_url: 'u' }];
    await updates.poll();
    msgs = await store.messages(owner, p.id);
    expect(msgs[msgs.length - 1]!.content).toContain('1.0.7');
  });
});