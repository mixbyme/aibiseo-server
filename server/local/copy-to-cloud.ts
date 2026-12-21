// 로컬(PGlite) 데이터를 클라우드 PostgreSQL 로 옮긴다. 대화·계정·구글 연결 등 전부.
//   (로컬 서버를 끈 뒤) DATABASE_URL=… npx tsx local/copy-to-cloud.ts [로컬 DB 폴더]
// - 대상에 마이그레이션을 먼저 적용하고, 외래 키 순서대로 행을 넣는다. 이미 있는 행은 건너뛴다(여러 번 실행해도 안전).
// - 값은 출력하지 않고 표 이름과 행 수만 보여 준다.
import { PGlite } from '@electric-sql/pglite';
import { join } from 'node:path';
import { openPostgresDb } from './postgres-db.js';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL 이 필요해요');
const dir = process.argv[2] ?? join(import.meta.dirname, '..', '.local', 'db');

const src = new PGlite(dir);
await src.waitReady;
const { sql, applied } = await openPostgresDb(url, { max: 1 });
console.log(`대상 마이그레이션 적용: ${applied.length ? applied.join(', ') : '이미 최신'}`);

type T = { schema: string; name: string };
const tables = (await src.query<T>(
  `select table_schema as schema, table_name as name from information_schema.tables
   where table_schema in ('auth','public') and table_type = 'BASE TABLE' and table_name <> '_migrations'`,
)).rows;
const key = (t: T) => `${t.schema}.${t.name}`;
const deps = (await src.query<{ child: string; parent: string }>(
  `select cn.nspname || '.' || c.relname as child, pn.nspname || '.' || p.relname as parent
   from pg_constraint k join pg_class c on c.oid = k.conrelid join pg_namespace cn on cn.oid = c.relnamespace
   join pg_class p on p.oid = k.confrelid join pg_namespace pn on pn.oid = p.relnamespace
   where k.contype = 'f'`,
)).rows;

// 부모 표부터
const order: T[] = [];
const seen = new Set<string>();
const visit = (t: T, stack = new Set<string>()) => {
  const k = key(t);
  if (seen.has(k) || stack.has(k)) return;
  stack.add(k);
  for (const d of deps.filter((d) => d.child === k && d.parent !== k)) {
    const p = tables.find((x) => key(x) === d.parent);
    if (p) visit(p, stack);
  }
  seen.add(k);
  order.push(t);
};
tables.forEach((t) => visit(t));

const exists = new Set((await sql.unsafe<{ k: string }[]>(
  `select table_schema || '.' || table_name as k from information_schema.tables where table_schema in ('auth','public')`,
)).map((r) => r.k));

const q = (s: string) => `"${s.replace(/"/g, '""')}"`;
let total = 0;
for (const t of order) {
  if (!exists.has(key(t))) { console.log(`- ${key(t)}: 대상에 표가 없어 건너뜀`); continue; }
  const rows = (await src.query<{ j: string }>(`select row_to_json(x)::text as j from ${q(t.schema)}.${q(t.name)} x`)).rows;
  const identity = (await src.query<{ c: string }>(
    `select column_name as c from information_schema.columns where table_schema = $1 and table_name = $2 and is_identity = 'YES'`, [t.schema, t.name],
  )).rows.map((r) => r.c);
  const target = `${q(t.schema)}.${q(t.name)}`;
  // 기본 키가 있으면 같은 키의 행은 로컬 값으로 덮어쓴다(예: 가입할 때 자동으로 생긴 profiles)
  const pk = (await src.query<{ c: string }>(
    `select a.attname as c from pg_index i join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
     where i.indrelid = $1::regclass and i.indisprimary`, [`${t.schema}.${t.name}`],
  )).rows.map((r) => r.c);
  const cols = (await src.query<{ c: string }>(
    `select column_name as c from information_schema.columns where table_schema = $1 and table_name = $2`, [t.schema, t.name],
  )).rows.map((r) => r.c).filter((c) => !pk.includes(c) && !identity.includes(c));
  const onConflict = pk.length && cols.length
    ? `on conflict (${pk.map(q).join(', ')}) do update set ${cols.map((c) => `${q(c)} = excluded.${q(c)}`).join(', ')}`
    : 'on conflict do nothing';
  let added = 0;
  for (const r of rows) {
    const res = await sql.unsafe(
      `insert into ${target} ${identity.length ? 'overriding system value' : ''} select * from json_populate_record(null::${target}, ($1::text)::json) ${onConflict}`,
      [r.j],
    );
    added += res.count;
  }
  for (const c of identity) {
    await sql.unsafe(`select setval(pg_get_serial_sequence($1, $2), greatest((select coalesce(max(${q(c)}), 0) from ${target}), 1))`, [`${t.schema}.${t.name}`, c]);
  }
  total += added;
  console.log(`- ${key(t)}: ${rows.length}행 중 ${added}행 옮김`);
}
console.log(`끝: 모두 ${total}행`);
await sql.end({ timeout: 5 });
await src.close();
