import postgres from 'postgres';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { userClaims, type Db, type Query } from '../src/db.js';

const serverRoot = join(import.meta.dirname, '..');
const migrationsDir = join(serverRoot, '..', 'supabase', 'migrations');

/** local-auth 가 쓰는 최소 모양(PGlite 와 같다) */
export interface PgLike {
  query<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<{ rows: T[] }>;
  transaction<T>(fn: (tx: { query<R = Record<string, unknown>>(text: string, params?: unknown[]): Promise<{ rows: R[] }> }) => Promise<T>): Promise<T>;
}

/** 로컬 서버와 같은 마이그레이션 목록(인증 대역 + supabase/migrations) */
export function migrationSteps() {
  return [
    { name: '0000_local_auth_stub', sql: readFileSync(join(serverRoot, 'local', 'auth-stub.sql'), 'utf8') },
    { name: '0000b_local_auth_identities', sql: readFileSync(join(serverRoot, 'local', 'auth-identities.sql'), 'utf8') },
    ...readdirSync(migrationsDir)
      .filter((f) => f.endsWith('.sql'))
      .sort()
      .map((f) => ({ name: f, sql: readFileSync(join(migrationsDir, f), 'utf8') })),
    { name: '0000c_local_auth_providers', sql: readFileSync(join(serverRoot, 'local', 'auth-providers.sql'), 'utf8') },
  ];
}

/**
 * 우리 코드는 jsonb 값을 이미 JSON 글자로 만들어 보낸다. postgres.js 기본값은 그 글자를 한 번 더 JSON 으로 감싸서
 * 배열이 글자로 저장되거나 검사에 걸린다(PGlite 와 다름) → 글자는 그대로 보낸다.
 */
export const jsonType = {
  to: 114,
  from: [114, 3802],
  serialize: (x: unknown) => (typeof x === 'string' ? x : JSON.stringify(x)),
  parse: (x: string) => JSON.parse(x) as unknown,
};

/**
 * 클라우드(일반 PostgreSQL, 예: Neon)에서 로컬 서버와 같은 구조로 쓴다.
 * - 처음 켤 때 마이그레이션을 적용한다(로컬 PGlite 와 같은 파일).
 * - 접속 계정이 BYPASSRLS 역할을 만들 수 없는 곳이면, 서비스 작업은 테이블 주인(접속 계정)으로 실행한다(주인은 RLS 를 거치지 않음).
 */
export async function openPostgresDb(url: string, opts: { max?: number } = {}) {
  const sql = postgres(url, { max: opts.max ?? 5, prepare: false, idle_timeout: 300, onnotice: () => {}, types: { json: jsonType } });

  await sql.unsafe('create table if not exists public._migrations (name text primary key, applied_at timestamptz not null default now())');
  const done = new Set((await sql.unsafe<{ name: string }[]>('select name from public._migrations')).map((r) => r.name));
  const applied: string[] = [];
  for (const step of migrationSteps()) {
    if (done.has(step.name)) continue;
    await sql.begin(async (tx) => {
      await tx.unsafe(step.sql);
      await tx.unsafe('insert into public._migrations (name) values ($1)', [step.name]);
    });
    applied.push(step.name);
  }
  // 접속 계정이 역할을 바꿀 수 있게(PG16+: 만든 역할이라도 SET 권한은 따로 받아야 한다)
  await sql.unsafe('grant anon, authenticated, service_role to current_user').catch(() => {});
  await sql.unsafe('revoke all on public._migrations from anon, authenticated').catch(() => {});
  const [sr] = await sql.unsafe<{ bypass: boolean }[]>("select rolbypassrls as bypass from pg_roles where rolname = 'service_role'");
  const serviceRole = sr?.bypass === true;

  async function run<T>(setup: (q: Query) => Promise<void>, fn: (q: Query) => Promise<T>): Promise<T> {
    return (await sql.begin(async (tx) => {
      const q: Query = async (text, params = []) => (await tx.unsafe(text, params as never[])) as never;
      await setup(q);
      return fn(q);
    })) as T;
  }

  const db: Db = {
    asUser: (userId, fn) =>
      run(async (q) => {
        await q('set local role authenticated');
        await q("select set_config('request.jwt.claims', $1, true)", [userClaims(userId)]);
      }, fn),
    asService: (fn) => run(async (q) => { if (serviceRole) await q('set local role service_role'); }, fn),
    close: () => sql.end({ timeout: 5 }),
  };

  const pg: PgLike = {
    query: async <T,>(text: string, params: unknown[] = []) => ({ rows: (await sql.unsafe(text, params as never[])) as unknown as T[] }),
    transaction: async <T,>(fn: Parameters<PgLike['transaction']>[0]) =>
      (await sql.begin(async (tx) =>
        fn({ query: async <R,>(text: string, params: unknown[] = []) => ({ rows: (await tx.unsafe(text, params as never[])) as unknown as R[] }) }),
      )) as T,
  };

  return { db, pg, sql, applied, serviceRole };
}
