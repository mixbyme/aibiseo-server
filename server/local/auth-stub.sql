-- 로컬 개발·테스트 전용: Supabase 가 제공하는 auth 스키마·역할의 최소 대역.
-- 실제 Supabase 에서는 이 파일을 쓰지 않는다(Supabase 가 이미 갖고 있다).
-- auth.uid() 는 Supabase 와 같은 방식(request.jwt.claims 의 sub)으로 읽는다.
-- 역할이 이미 있으면 건너뛴다. BYPASSRLS 를 만들 수 없는 클라우드 DB(예: Neon)는 일반 역할로 만들고,
-- 서버가 서비스 작업을 테이블 주인 권한으로 실행한다(local/postgres-db.ts).
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    begin
      create role service_role nologin bypassrls;
    exception when insufficient_privilege then
      create role service_role nologin;
    end;
  end if;
end $$;
create schema auth;
grant usage on schema auth to anon, authenticated, service_role;
grant usage on schema public to anon, authenticated, service_role;
-- Supabase 기본값처럼 public 의 새 테이블은 모든 API 역할에 권한이 열린다 → 마이그레이션이 직접 막아야 한다.
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
create table auth.users (
  id           uuid primary key,
  email        text,
  is_anonymous boolean not null default false,
  created_at   timestamptz not null default now()
);
-- 로컬 인증 서버(local/local-auth.ts)가 쓰는 갱신 토큰. 원문은 저장하지 않고 해시만 둔다.
create table auth.refresh_tokens (
  token_hash  text primary key,
  user_id     uuid not null references auth.users (id) on delete cascade,
  revoked     boolean not null default false,
  created_at  timestamptz not null default now()
);
create function auth.uid() returns uuid language sql stable as $$
  select coalesce(
    nullif(current_setting('request.jwt.claim.sub', true), ''),
    (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')
  )::uuid
$$;
grant execute on function auth.uid() to anon, authenticated, service_role;
