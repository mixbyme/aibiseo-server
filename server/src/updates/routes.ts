import { readFileSync } from 'node:fs';
import type { Context, Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { UpdateError, type AppUpdates } from './service.js';
import type { ToolDef } from '../ai/types.js';

const fail = (status: 400 | 403 | 404 | 409 | 503, code: string, message: string): never => {
  throw new HTTPException(status, {
    res: new Response(JSON.stringify({ error: { code, message } }), { status, headers: { 'content-type': 'application/json; charset=utf-8' } }),
  });
};
const wrap = async <T>(fn: () => Promise<T>): Promise<T> => {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof UpdateError) fail(e.status, e.code, e.message);
    throw e;
  }
};

function baseOf(c: Context, configured?: string) {
  if (configured) return configured.replace(/\/$/, '');
  const proto = c.req.header('x-forwarded-proto') ?? new URL(c.req.url).protocol.replace(':', '');
  const host = c.req.header('x-forwarded-host') ?? c.req.header('host') ?? new URL(c.req.url).host;
  return `${proto}://${host}`;
}

let icon: Buffer | null = null;

/** 로그인 없이 SideStore 가 읽는 주소: /sidestore/<비밀 키>/... */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function updatePublicRoutes(app: Hono<any>, updates: AppUpdates, publicBaseUrl?: string) {
  const guard = (c: Context) => {
    if (!updates.available || !updates.checkSourceKey(c.req.param('key') ?? '')) fail(404, 'not_found', '찾을 수 없어요');
  };
  app.get('/sidestore/:key/source.json', async (c) => {
    guard(c);
    const key = c.req.param('key');
    return c.json(await wrap(() => updates.source(`${baseOf(c, publicBaseUrl)}/sidestore/${key}`)));
  });
  app.get('/sidestore/:key/icon.png', (c) => {
    guard(c);
    icon ??= readFileSync(new URL('../../assets/icon-256.png', import.meta.url));
    return c.body(new Uint8Array(icon), 200, { 'content-type': 'image/png', 'cache-control': 'public, max-age=86400' });
  });
  app.get('/sidestore/:key/ipa/:asset', async (c) => {
    guard(c);
    return c.redirect(await wrap(() => updates.assetUrl(c.req.param('asset'))), 302);
  });
}

const Start = z.object({ request: z.string().trim().min(2).max(4000), conversationId: z.uuid().optional() });

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function updateRoutes(app: Hono<any>, updates: AppUpdates, sourcePath: string, publicBaseUrl?: string) {
  app.get('/v1/app-updates', async (c) => {
    const userId = c.get('userId') as string;
    const owner = await updates.isOwner(userId);
    return c.json({
      available: updates.available,
      owner,
      sourceUrl: owner && updates.available ? `${baseOf(c, publicBaseUrl)}${sourcePath}` : null,
      updates: owner ? await updates.list(userId) : [],
    });
  });
  app.post('/v1/app-updates', async (c) => {
    const p = Start.safeParse(await c.req.json().catch(() => null));
    if (!p.success) fail(400, 'bad_request', '요청 내용을 확인해 주세요');
    return c.json(await wrap(() => updates.start(c.get('userId'), p.data!.request, p.data!.conversationId ?? null)), 201);
  });
  app.get('/v1/app-updates/:id', async (c) => {
    const id = c.req.param('id');
    if (!z.uuid().safeParse(id).success) fail(404, 'not_found', '찾을 수 없어요');
    const r = await updates.get(c.get('userId'), id);
    return r ? c.json(r) : fail(404, 'not_found', '찾을 수 없어요');
  });
}

const ProposeInput = z.object({ request: z.string().trim().min(2).max(2000), title: z.string().trim().min(1).max(40) });

/** 앱 주인에게만 주는 도구: 앱 자체를 고치는 업데이트 카드(사용자가 눌러야 시작). */
export const APP_UPDATE_TOOL: ToolDef = {
  name: 'propose_app_update',
  description:
    '사용자가 이 AI 비서 앱 자체를 바꿔 달라고 할 때 사용한다(예: "앱에 할 일 탭 추가해 줘", "채팅 글씨 크게 해 줘", "설정에 다크 모드 넣어 줘", "앱 업데이트해서 ~"). ' +
    'AI 가 앱 코드를 고치고 새 버전을 만들어, 사용자가 아이폰의 SideStore 에서 업데이트하면 적용된다(15~30분). ' +
    'request 에는 바꿀 내용을 구체적으로(화면 위치·동작·조건, 사용자가 말한 것만), title 은 짧은 제목. ' +
    '"내 기능" 탭에 작은 도구를 만들어 달라고 하면 build_feature 를 쓴다. 무엇을 바꿀지 애매하면 먼저 짧게 묻는다.',
  inputSchema: {
    type: 'object',
    properties: {
      title: { type: 'string', description: '짧은 제목(예: "할 일 탭 추가")' },
      request: { type: 'string', description: '바꿀 내용(구체적으로)' },
    },
    required: ['title', 'request'],
  },
  run: async (input) => {
    const p = ProposeInput.safeParse(input);
    if (!p.success) return { result: '입력이 올바르지 않다.', isError: true };
    return {
      result: `앱 업데이트 카드('${p.data.title}')를 보여 줬다. 아직 시작되지 않았다. 사용자가 카드에서 '업데이트 시작'을 눌러야 AI 가 앱을 고친다. 시작했다고 말하지 말고, 카드를 확인해 달라고 짧게 말한다.`,
      action: { kind: 'app_update', title: p.data.title, request: p.data.request },
    };
  },
};

const TeamUpdate = z.object({ text: z.string().trim().min(2).max(4000), projectId: z.uuid().optional() });

/** 문장 끝의 @ 를 뗀다(AI 팀에서 "…해 줘 @" 이면 앱 업데이트) */
export const stripAt = (t: string) => t.replace(/[@＠]\s*$/, '').trim();

/**
 * AI 팀 채널에서 끝에 @ 를 붙여 보낸 말 → 앱 자체 업데이트.
 * 사용자가 그 채널에서 앞서 말한 내용도 함께 넘겨, 사용자가 말한 것을 바탕으로 고치게 한다.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function teamUpdateRoutes(app: Hono<any>, updates: AppUpdates, store: import('../team/store.js').TeamStore) {
  updates.projectReport = async (userId, projectId, text, ok, updateId) => {
    await store.addMessage(userId, projectId, { authorKind: 'agent', authorName: 'AI 개발자', authorRole: 'developer', content: text, data: { appUpdateId: updateId, ok } });
  };
  app.post('/v1/team/app-update', async (c) => {
    const userId = c.get('userId') as string;
    const p = TeamUpdate.safeParse(await c.req.json().catch(() => null));
    if (!p.success) fail(400, 'bad_request', '요청 내용을 확인해 주세요');
    const { text, projectId } = p.data!;
    const ask = stripAt(text);
    if (ask.length < 2) fail(400, 'bad_request', '무엇을 바꿀지 @ 앞에 적어 주세요');
    if (!updates.available) fail(503, 'not_configured', '앱 업데이트가 아직 켜져 있지 않아요.');
    if (!(await updates.isOwner(userId))) fail(403, 'not_owner', '앱 업데이트는 앱 주인만 할 수 있어요.');

    let project = projectId ? await store.project(userId, projectId) : null;
    if (projectId && !project) fail(404, 'not_found', '프로젝트를 찾을 수 없어요');
    const earlier = project
      ? (await store.messages(userId, project.id)).filter((m) => m.authorKind === 'user').slice(-6).map((m) => stripAt(m.content)).filter((m) => m && m !== ask)
      : [];
    project ??= await store.createProject(userId, `앱 업데이트: ${ask.replace(/\s+/g, ' ').slice(0, 20)}`, ask);
    await store.addMessage(userId, project.id, { authorKind: 'user', content: text });
    const request = earlier.length ? `${ask}\n\n(참고: 같은 대화에서 사용자가 앞서 말한 내용)\n- ${earlier.join('\n- ')}` : ask;
    const u = await wrap(() => updates.start(userId, request, null, project!.id)).catch(async (e) => {
      await store.addMessage(userId, project!.id, { authorKind: 'system', kind: 'error', content: '앱 업데이트를 시작하지 못했어요. 잠시 후 다시 해 주세요.' });
      throw e;
    });
    await store.addMessage(userId, project.id, {
      authorKind: 'agent',
      authorName: 'AI 개발자',
      authorRole: 'developer',
      content: '말씀하신 대로 앱을 고칠게요. AI 가 코드를 고치고 빌드까지 확인한 뒤 새 버전을 만들어요(10~30분). 끝나면 여기에 알려 드릴게요.',
      data: { appUpdateId: u.id },
    });
    await store.update(project.id, { status: 'done', phase: '', error: null });
    return c.json((await store.project(userId, project.id))!, 201);
  });
}
