import type { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { WatchError, WatchInput, type WatchService } from './service.js';

const err = (status: 400 | 404 | 409, code: string, message: string) => new HTTPException(status, { res: Response.json({ error: { code, message } }, { status }) });
const wrap = async <T>(p: Promise<T>): Promise<T> => {
  try { return await p; } catch (e) {
    if (e instanceof WatchError) throw err(e.status, e.code, e.message);
    throw e;
  }
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function watchRoutes(app: Hono<any>, watches: WatchService) {
  const user = (c: { get: (k: string) => unknown }) => c.get('userId') as string;
  const id = (raw: string) => {
    const p = z.uuid().safeParse(raw);
    if (!p.success) throw err(404, 'not_found', '감시를 찾을 수 없어요');
    return p.data;
  };
  app.get('/v1/watches', async (c) => c.json(await watches.list(user(c))));
  app.post('/v1/watches', async (c) => {
    const p = WatchInput.safeParse(await c.req.json().catch(() => null));
    if (!p.success) throw err(400, 'bad_request', '감시 조건을 확인해 주세요');
    return c.json(await wrap(watches.create(user(c), p.data)));
  });
  app.post('/v1/watches/seen', async (c) => { await watches.markSeen(user(c)); return c.json({ ok: true }); });
  app.post('/v1/watches/:id/pause', async (c) => {
    const p = z.object({ paused: z.boolean() }).safeParse(await c.req.json().catch(() => null));
    if (!p.success) throw err(400, 'bad_request', '요청을 확인해 주세요');
    return c.json(await wrap(watches.setPaused(user(c), id(c.req.param('id')), p.data.paused)));
  });
  app.delete('/v1/watches/:id', async (c) => { await wrap(watches.remove(user(c), id(c.req.param('id')))); return c.json({ ok: true }); });
}
