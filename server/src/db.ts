import postgres from 'postgres';

/** 파라미터 바인딩 쿼리. 문자열 이어붙이기로 SQL 을 만들지 않는다. */
export type Query = <T = Record<string, unknown>>(text: string, params?: unknown[]) => Promise<T[]>;

/**
 * 모든 DB 작업은 둘 중 하나로만 한다.
 *  - asUser: `authenticated` 역할 + 해당 사용자의 JWT claims 로 실행 → RLS 가 다른 사용자 행을 막는다.
 *  - asService: `service_role` 로 실행 → 요금제·사용량 같은 서버 전용 작업. 사용자 입력으로 범위를 정하지 않는다.
 */
export interface Db {
  asUser<T>(userId: string, fn: (q: Query) => Promise<T>): Promise<T>;
  asService<T>(fn: (q: Query) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export function userClaims(userId: string): string {
  return JSON.stringify({ sub: userId, role: 'authenticated' });
}

export function postgresDb(url: string): Db {
  // Supabase 연결 풀러(트랜잭션 모드)와 호환되도록 prepared statement 를 끈다.
  const sql = postgres(url, { max: 10, prepare: false, idle_timeout: 30 });

  async function run<T>(setup: (q: Query) => Promise<void>, fn: (q: Query) => Promise<T>): Promise<T> {
    const result = await sql.begin(async (tx) => {
      const q: Query = async (text, params = []) =>
        (await tx.unsafe(text, params as postgres.ParameterOrJSON<never>[])) as never;
      await setup(q);
      return fn(q);
    });
    return result as T;
  }

  return {
    asUser: (userId, fn) =>
      run(async (q) => {
        await q('set local role authenticated');
        await q("select set_config('request.jwt.claims', $1, true)", [userClaims(userId)]);
      }, fn),
    asService: (fn) =>
      run(async (q) => {
        await q('set local role service_role');
      }, fn),
    close: () => sql.end({ timeout: 5 }),
  };
}
