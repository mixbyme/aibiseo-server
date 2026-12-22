import { PGlite } from '@electric-sql/pglite';
import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { userClaims, type Db, type Query } from '../src/db.js';

const serverRoot = join(import.meta.dirname, '..');
const migrationsDir = join(serverRoot, '..', 'supabase', 'migrations');

/**
 * 로컬 개발용 PostgreSQL(PGlite: 실제 Postgres 를 Node 안에서 실행).
 * Supabase 와 같은 역할·RLS·마이그레이션을 쓰고, 서버의 Db 인터페이스로 감싼다.
 * dataDir 을 주면 디스크에 저장되고(서버를 껐다 켜도 유지), 없으면 메모리에서만 쓴다(테스트).
 */
export async function openPgliteDb(dataDir?: string) {
  if (dataDir) mkdirSync(dataDir, { recursive: true });
  const pg = dataDir ? new PGlite(dataDir) : new PGlite();
  await pg.waitReady;

  await pg.exec('create table if not exists public._migrations (name text primary key, applied_at timestamptz not null default now())');
  const done = new Set((await pg.query<{ name: string }>('select name from public._migrations')).rows.map((r) => r.name));
  const steps: { name: string; sql: string }[] = [
    { name: '0000_local_auth_stub', sql: readFileSync(join(serverRoot, 'local', 'auth-stub.sql'), 'utf8') },
    { name: '0000b_local_auth_identities', sql: readFileSync(join(serverRoot, 'local', 'auth-identities.sql'), 'utf8') },
    ...readdirSync(migrationsDir)
      .filter((f) => f.endsWith('.sql'))
      .sort()
      .map((f) => ({ name: f, sql: readFileSync(join(migrationsDir, f), 'utf8') })),
    { name: '0000c_local_auth_providers', sql: readFileSync(join(serverRoot, 'local', 'auth-providers.sql'), 'utf8') },
  ];
  const applied: string[] = [];
  for (const step of steps) {
    if (done.has(step.name)) continue;
    await pg.transaction(async (tx) => {
      await tx.exec(step.sql);
      await tx.query('insert into public._migrations (name) values ($1)', [step.name]);
    });
    applied.push(step.name);
  }
  await pg.exec('revoke all on public._migrations from anon, authenticated');

  const run = <T>(setup: string[], params: unknown[][], fn: (q: Query) => Promise<T>) =>
    pg.transaction(async (tx) => {
      for (let i = 0; i < setup.length; i++) await tx.query(setup[i]!, params[i] ?? []);
      const q: Query = async (text, p = []) => (await tx.query(text, p)).rows as never;
      return fn(q);
    });

  const db: Db = {
    asUser: (userId, fn) =>
      run(['set local role authenticated', "select set_config('request.jwt.claims', $1, true)"], [[], [userClaims(userId)]], fn),
    asService: (fn) => run(['set local role service_role'], [], fn),
    close: () => pg.close(),
  };

  async function addUser(opts: { anonymous?: boolean } = {}): Promise<string> {
    const id = randomUUID();
    await pg.query('insert into auth.users (id, is_anonymous) values ($1, $2)', [id, opts.anonymous ?? false]);
    return id;
  }

  return { db, pg, addUser, applied };
}
