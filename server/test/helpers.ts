import { openPgliteDb } from '../local/pglite-db.js';

/** Supabase 와 같은 역할·RLS 를 가진 메모리 DB. 로컬 개발 서버와 같은 코드로 만든다. */
export async function makeTestDb() {
  return openPgliteDb();
}
