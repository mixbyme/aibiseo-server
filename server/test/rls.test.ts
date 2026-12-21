import { beforeEach, describe, expect, it } from 'vitest';
import { makeTestDb } from './helpers.js';
import * as repo from '../src/repo.js';

describe('사용자 간 데이터 분리 (RLS)', () => {
  let t: Awaited<ReturnType<typeof makeTestDb>>;
  let a: string;
  let b: string;
  let convA: string;

  beforeEach(async () => {
    t = await makeTestDb();
    a = await t.addUser();
    b = await t.addUser();
    convA = await t.db.asUser(a, async (q) => {
      const id = await repo.createConversation(q, 'A의 비밀 대화');
      await repo.addMessage(q, id, 'user', 'A의 개인 정보');
      return id;
    });
  });

  it('새 사용자는 기본 사용 한도 프로필로 시작한다', async () => {
    const rows = await t.db.asUser(a, (q) => q<{ plan_id: string }>('select plan_id from public.profiles'));
    expect(rows).toEqual([{ plan_id: 'basic' }]);
  });

  it('다른 사용자의 대화·메시지는 보이지 않는다', async () => {
    const seen = await t.db.asUser(b, async (q) => ({
      convs: await repo.listConversations(q),
      exists: await repo.conversationExists(q, convA),
      msgs: await repo.listMessages(q, convA),
      profiles: await q('select id from public.profiles'),
    }));
    expect(seen.convs).toEqual([]);
    expect(seen.exists).toBe(false);
    expect(seen.msgs).toEqual([]);
    expect(seen.profiles).toEqual([{ id: b }]);
  });

  it('다른 사용자의 대화에 메시지를 넣을 수 없다', async () => {
    await expect(t.db.asUser(b, (q) => repo.addMessage(q, convA, 'user', '끼어들기'))).rejects.toThrow();
  });

  it('다른 사용자 이름으로 대화를 만들 수 없다', async () => {
    await expect(
      t.db.asUser(b, (q) => q('insert into public.conversations (user_id, title) values ($1, $2)', [a, '위장'])),
    ).rejects.toThrow();
  });

  it('다른 사용자의 대화를 지우거나 고칠 수 없다', async () => {
    const deleted = await t.db.asUser(b, (q) => repo.deleteConversation(q, convA));
    expect(deleted).toBe(false);
    await t.db.asUser(b, (q) => q("update public.conversations set title = '해킹' where id = $1", [convA]));
    const title = await t.db.asUser(a, (q) => q<{ title: string }>('select title from public.conversations'));
    expect(title).toEqual([{ title: 'A의 비밀 대화' }]);
  });

  it('사용자는 자기 사용 한도를 바꿀 수 없다', async () => {
    await expect(t.db.asUser(a, (q) => q("update public.profiles set plan_id = 'basic' where id = $1", [a]))).rejects.toThrow();
  });

  it('사용자는 표시 이름만 바꿀 수 있다', async () => {
    await t.db.asUser(a, (q) => q("update public.profiles set display_name = '용호' where id = $1", [a]));
    const rows = await t.db.asUser(a, (q) => q<{ display_name: string }>('select display_name from public.profiles'));
    expect(rows).toEqual([{ display_name: '용호' }]);
  });

  it('사용자는 사용량 기록을 만들거나 지울 수 없다', async () => {
    await expect(
      t.db.asUser(a, (q) =>
        q("insert into public.usage_events (user_id, provider, model, tier, status) values ($1, 'x', 'x', 'light', 'ok')", [a]),
      ),
    ).rejects.toThrow();
    await expect(t.db.asUser(a, (q) => q('delete from public.usage_events'))).rejects.toThrow();
  });

  it('로그인하지 않은(anon) 역할은 아무것도 읽을 수 없다', async () => {
    await expect(
      t.pg.transaction(async (tx) => {
        await tx.query('set local role anon');
        return tx.query('select * from public.conversations');
      }),
    ).rejects.toThrow();
  });

  it('대화를 지우면 메시지도 함께 지워진다', async () => {
    await t.db.asUser(a, (q) => repo.deleteConversation(q, convA));
    const left = await t.db.asService((q) => q('select id from public.messages'));
    expect(left).toEqual([]);
  });
});
