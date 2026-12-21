import type { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { isSafePath } from './checks.js';
import { TeamError, type TeamService } from './service.js';

type Env = { Variables: { userId: string } };

const Text = z.object({ text: z.string().trim().min(1).max(4000) });
const AgentPatch = z
  .object({
    name: z.string().trim().min(1).max(30).optional(),
    family: z.enum(['claude', 'gpt', 'gemini', 'auto']).optional(),
    specialty: z.string().trim().max(200).optional(),
    instructions: z.string().trim().max(2000).optional(),
    enabled: z.boolean().optional(),
  })
  .strict();
const Uuid = z.uuid();

function fail(status: 400 | 404 | 409 | 429 | 503, code: string, message: string): never {
  throw new HTTPException(status, {
    res: new Response(JSON.stringify({ error: { code, message } }), { status, headers: { 'content-type': 'application/json; charset=utf-8' } }),
  });
}

async function body<T>(c: { req: { json: () => Promise<unknown> } }, schema: z.ZodType<T>): Promise<T> {
  const parsed = schema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) fail(400, 'bad_request', '요청 형식이 올바르지 않아요');
  return parsed.data;
}

function id(v: string): string {
  if (!Uuid.safeParse(v).success) fail(404, 'not_found', '프로젝트를 찾을 수 없어요');
  return v;
}

async function wrap<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof TeamError) fail(e.status, e.code, e.message);
    throw e;
  }
}

const TYPES: Record<string, string> = {
  html: 'text/html; charset=utf-8', css: 'text/css; charset=utf-8', js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8',
  json: 'application/json; charset=utf-8', svg: 'image/svg+xml', md: 'text/plain; charset=utf-8', txt: 'text/plain; charset=utf-8',
};

/**
 * 결과물 미리보기(로그인 없이 휴대폰 브라우저로 연다). 주소에 추측할 수 없는 토큰이 들어 있다.
 * AI 가 만든 코드는 sandbox(고유 출처)로 격리해 우리 서버의 다른 기능에 접근하지 못하게 한다.
 * secureHeaders 보다 먼저 등록해야 한다(그 미들웨어의 CORP 가 하위 파일 로딩을 막기 때문).
 */
export function previewRoutes(app: Hono<Env>, team: TeamService) {
  const serve = async (c: { req: { param: (k: string) => string | undefined } } & { body: (b: string | null, s: number, h: Record<string, string>) => Response; redirect: (u: string) => Response }, token: string, path: string) => {
    if (!isSafePath(path)) return c.body('없음', 404, { 'content-type': 'text/plain; charset=utf-8' });
    const content = await team.store.fileByToken(token, path);
    if (content === null) return c.body('파일이 없어요', 404, { 'content-type': 'text/plain; charset=utf-8' });
    const ext = path.slice(path.lastIndexOf('.') + 1).toLowerCase();
    return c.body(content, 200, {
      'content-type': TYPES[ext] ?? 'text/plain; charset=utf-8',
      'content-security-policy': "sandbox allow-scripts allow-forms allow-popups allow-modals; default-src 'self' 'unsafe-inline' data: blob:; img-src 'self' data: blob: https:; connect-src 'none'",
      'cross-origin-resource-policy': 'cross-origin',
      'access-control-allow-origin': '*',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'cache-control': 'no-store',
    });
  };
  app.get('/p/:token', (c) => c.redirect(`/p/${c.req.param('token')}/index.html`));
  app.get('/p/:token/:path{.+}', (c) => serve(c as never, c.req.param('token'), c.req.param('path')));
}

export function teamRoutes(app: Hono<Env>, team: TeamService) {
  app.get('/v1/team/agents', async (c) => c.json({ agents: await team.store.agents(c.get('userId')) }));

  app.patch('/v1/team/agents/:id', async (c) => {
    const patch = await body(c, AgentPatch);
    const a = await team.store.updateAgent(c.get('userId'), id(c.req.param('id')), patch);
    if (!a) fail(404, 'not_found', '팀원을 찾을 수 없어요');
    return c.json(a);
  });

  app.get('/v1/projects', async (c) => c.json({ projects: await team.store.projects(c.get('userId')) }));

  app.post('/v1/projects', async (c) => {
    const { text } = await body(c, Text);
    return c.json(await wrap(() => team.start(c.get('userId'), text)), 201);
  });

  app.get('/v1/projects/:id', async (c) => {
    const userId = c.get('userId');
    const pid = id(c.req.param('id'));
    const p = await team.store.project(userId, pid);
    if (!p) fail(404, 'not_found', '프로젝트를 찾을 수 없어요');
    const files = await team.store.files(userId, pid);
    const entry = files.find((f) => f.path === 'index.html')?.path ?? files.find((f) => f.path.endsWith('.html'))?.path ?? null;
    const token = entry ? await team.store.previewToken(userId, pid) : null;
    return c.json({ ...p, previewPath: token && entry ? `/p/${token}/${entry}` : null, fileCount: files.length });
  });

  app.get('/v1/projects/:id/messages', async (c) => {
    const after = Math.max(0, Number(c.req.query('after') ?? 0) || 0);
    return c.json({ messages: await team.store.messages(c.get('userId'), id(c.req.param('id')), after) });
  });

  app.get('/v1/projects/:id/files', async (c) => {
    const files = await team.store.files(c.get('userId'), id(c.req.param('id')));
    const path = c.req.query('path');
    if (path) {
      const f = files.find((x) => x.path === path);
      if (!f) fail(404, 'not_found', '파일이 없어요');
      return c.json(f);
    }
    return c.json({ files: files.map((f) => ({ path: f.path, chars: f.content.length, version: f.version, authorName: f.authorName })) });
  });

  app.post('/v1/projects/:id/messages', async (c) => {
    const { text } = await body(c, Text);
    await wrap(() => team.followUp(c.get('userId'), id(c.req.param('id')), text));
    return c.json({ ok: true }, 202);
  });

  app.post('/v1/projects/:id/retry', async (c) => {
    await wrap(() => team.retry(c.get('userId'), id(c.req.param('id'))));
    return c.json({ ok: true }, 202);
  });

  app.post('/v1/projects/:id/stop', async (c) => {
    const stopped = await team.stop(c.get('userId'), id(c.req.param('id')));
    return c.json({ ok: stopped });
  });

  app.delete('/v1/projects/:id', async (c) => {
    if (!(await team.remove(c.get('userId'), id(c.req.param('id'))))) fail(404, 'not_found', '프로젝트를 찾을 수 없어요');
    return c.json({ ok: true });
  });
}
