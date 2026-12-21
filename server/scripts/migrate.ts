// supabase/migrations/*.sql 을 순서대로 한 번씩 적용한다.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL 이 필요합니다 (server/.env)');

const dir = join(import.meta.dirname, '..', '..', 'supabase', 'migrations');
const sql = postgres(url, { max: 1, prepare: false });

try {
  await sql`create table if not exists public._migrations (name text primary key, applied_at timestamptz not null default now())`;
  await sql`revoke all on public._migrations from anon, authenticated`.catch(() => {});
  const done = new Set((await sql<{ name: string }[]>`select name from public._migrations`).map((r) => r.name));
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    if (done.has(file)) continue;
    const text = readFileSync(join(dir, file), 'utf8');
    await sql.begin(async (tx) => {
      await tx.unsafe(text);
      await tx`insert into public._migrations (name) values (${file})`;
    });
    console.log(`적용: ${file}`);
  }
  console.log('마이그레이션 완료');
} finally {
  await sql.end();
}
