import type { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { AppError, type AppService } from './service.js';
import type { ToolDef } from '../ai/types.js';

const UUID = z.uuid();
const Create = z.object({ name: z.string().trim().min(1).max(30), icon: z.string().trim().max(8).optional(), request: z.string().trim().min(2).max(2000) });
const Edit = z.object({ request: z.string().trim().min(2).max(2000) });
const Restore = z.object({ version: z.number().int().min(1) });
const Ask = z.object({ prompt: z.string().trim().min(1).max(4000) });

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function appRoutes(app: Hono<any>, apps: AppService) {
  const fail = (status: 400 | 404 | 409 | 429, code: string, message: string): never => {
    throw new HTTPException(status, {
      res: new Response(JSON.stringify({ error: { code, message } }), { status, headers: { 'content-type': 'application/json; charset=utf-8' } }),
    });
  };
  const id = (v: string) => (UUID.safeParse(v).success ? v : fail(404, 'not_found', '기능을 찾을 수 없어요'));
  const wrap = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof AppError) fail(e.status, e.code, e.message);
      throw e;
    }
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const body = async <T>(c: any, schema: z.ZodType<T>): Promise<T> => {
    const r = schema.safeParse(await c.req.json().catch(() => null));
    if (!r.success) fail(400, 'bad_request', '요청 형식이 올바르지 않아요');
    return r.data as T;
  };

  app.get('/v1/apps', async (c) => c.json({ apps: await apps.list(c.get('userId')) }));
  app.post('/v1/apps', async (c) => c.json(await wrap(async () => apps.create(c.get('userId'), await body(c, Create))), 201));
  app.get('/v1/apps/:id', async (c) => {
    const a = await apps.get(c.get('userId'), id(c.req.param('id')));
    return a ? c.json(a) : fail(404, 'not_found', '기능을 찾을 수 없어요');
  });
  app.get('/v1/apps/:id/html', async (c) => {
    const html = await apps.html(c.get('userId'), id(c.req.param('id')));
    return html ? c.json({ html }) : fail(404, 'not_ready', '아직 만들어지지 않았어요');
  });
  app.post('/v1/apps/:id/edit', async (c) => c.json(await wrap(async () => apps.edit(c.get('userId'), id(c.req.param('id')), (await body(c, Edit)).request))));
  app.get('/v1/apps/:id/versions', async (c) => c.json({ versions: await apps.versions(c.get('userId'), id(c.req.param('id'))) }));
  app.post('/v1/apps/:id/restore', async (c) => c.json(await wrap(async () => apps.restore(c.get('userId'), id(c.req.param('id')), (await body(c, Restore)).version))));
  app.delete('/v1/apps/:id', async (c) => ((await apps.remove(c.get('userId'), id(c.req.param('id')))) ? c.json({ ok: true }) : fail(404, 'not_found', '기능을 찾을 수 없어요')));
  app.get('/v1/apps/:id/data', async (c) => c.json({ data: await wrap(() => apps.load(c.get('userId'), id(c.req.param('id')))) }));
  app.put('/v1/apps/:id/data', async (c) => {
    const d = await c.req.json().catch(() => null);
    await wrap(() => apps.save(c.get('userId'), id(c.req.param('id')), (d as { data?: unknown } | null)?.data ?? {}));
    return c.json({ ok: true });
  });
  app.post('/v1/apps/:id/ask', async (c) => c.json({ text: await wrap(async () => apps.ask(c.get('userId'), id(c.req.param('id')), (await body(c, Ask)).prompt)) }));
}

const BuildInput = z.object({
  name: z.string().trim().min(1).max(30),
  icon: z.string().trim().max(8).optional(),
  request: z.string().trim().min(2).max(2000),
  app_id: z.uuid().optional(),
});

/** AI 비서가 "~ 기능 만들어 줘 / 앱에 ~ 넣어 줘 / ○○ 기능 고쳐 줘"를 처리하는 도구(사용자마다 따로 만든다). */
export function appBuilderTool(apps: AppService, userId: string): ToolDef {
  return {
    name: 'build_feature',
    description:
      '사용자가 앱에 새 기능·화면·도구·게임을 만들어 달라거나("가계부 만들어 줘", "물 마신 거 기록하는 기능 넣어 줘") 이미 만든 기능을 고쳐 달라고 할 때 사용한다. ' +
      '실제로 동작하는 작은 앱을 만들어 사용자의 "내 기능" 탭과 채팅 카드에 바로 추가한다(다시 설치할 필요 없음). ' +
      'name: 짧은 이름(예: "가계부"), icon: 이모지 하나, request: 만들 것·고칠 것을 구체적으로(사용자가 말한 조건을 빠짐없이, 화면 구성·저장할 것 포함). ' +
      '이미 있는 기능을 고칠 때는 app_id 에 그 기능의 id 를 넣는다(시스템 안내의 "내 기능" 목록 참고). ' +
      '앱의 기본 틀(탭, 로그인, 전화, 설정)을 바꾸는 요청은 이 도구로 할 수 없으니, 대신 할 수 있는 기능으로 제안한다.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '기능 이름(짧게)' },
        icon: { type: 'string', description: '이모지 하나' },
        request: { type: 'string', description: '만들거나 고칠 내용(구체적으로)' },
        app_id: { type: 'string', description: '고칠 기능의 id (새로 만들 때는 비움)' },
      },
      required: ['name', 'request'],
    },
    run: async (input) => {
      const p = BuildInput.safeParse(input);
      if (!p.success) return { result: `입력이 올바르지 않다: ${p.error.issues.map((i) => i.message).join(', ')}`, isError: true };
      try {
        const a = p.data.app_id
          ? await apps.edit(userId, p.data.app_id, p.data.request)
          : await apps.create(userId, { name: p.data.name, icon: p.data.icon, request: p.data.request });
        return {
          result: `'${a.name}' 기능을 ${p.data.app_id ? '고치기' : '만들기'} 시작했다(1~2분). 카드에 진행 상황이 보이고, 끝나면 카드나 "내 기능" 탭에서 바로 열 수 있다. 다 됐다고 말하지 말고, 만드는 중이라고 짧게 말한다.`,
          action: { kind: 'app', appId: a.id, name: a.name, icon: a.icon, edit: Boolean(p.data.app_id) },
        };
      } catch (e) {
        return { result: e instanceof AppError ? e.message : '기능 만들기를 시작하지 못했다.', isError: true };
      }
    },
  };
}
