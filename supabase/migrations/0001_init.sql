-- AI 비서 — 2단계 기본 스키마
-- Supabase(PostgreSQL)용. auth.users / auth.uid() / anon·authenticated·service_role 역할은 Supabase가 제공한다.
--
-- 데이터 분리 원칙
--   * 사용자 데이터가 있는 모든 테이블에 user_id 를 두고 RLS 를 켠다.
--   * API 서버는 요청마다 트랜잭션 안에서 `set local role authenticated` + JWT claims 를 설정하고
--     사용자 데이터를 다루므로, 서버 코드에 실수가 있어도 DB 가 다른 사용자 행을 돌려주지 않는다.
--   * 요금제 변경·사용량 기록은 사용자 역할로는 불가능하고, 서버의 서비스 경로에서만 한다.

-- ───────────────────────── 요금제 ─────────────────────────
create table public.plans (
  id                      text primary key,
  name                    text not null,
  monthly_cost_limit_usd  numeric(10, 4) not null check (monthly_cost_limit_usd >= 0),
  daily_request_limit     integer not null check (daily_request_limit >= 0),
  allowed_tiers           text[] not null
);

insert into public.plans (id, name, monthly_cost_limit_usd, daily_request_limit, allowed_tiers) values
  ('free', '무료', 0.30, 30,  array['light', 'standard']),
  ('pro',  '프로', 6.00, 600, array['light', 'standard', 'heavy']);

-- ───────────────────────── 프로필 ─────────────────────────
create table public.profiles (
  id            uuid primary key references auth.users (id) on delete cascade,
  display_name  text check (char_length(display_name) <= 40),
  plan_id       text not null default 'free' references public.plans (id),
  created_at    timestamptz not null default now()
);

-- 회원가입 시 프로필 자동 생성
create function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.profiles (id) values (new.id) on conflict (id) do nothing;
  return new;
end;
$$;

create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- ───────────────────────── 대화 ─────────────────────────
create table public.conversations (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null default auth.uid() references auth.users (id) on delete cascade,
  title       text check (char_length(title) <= 120),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  unique (id, user_id)
);
create index conversations_user_updated_idx on public.conversations (user_id, updated_at desc);

create table public.messages (
  id               uuid primary key default gen_random_uuid(),
  conversation_id  uuid not null,
  user_id          uuid not null default auth.uid(),
  role             text not null check (role in ('user', 'assistant')),
  content          text not null check (char_length(content) <= 100000),
  model            text,
  created_at       timestamptz not null default now(),
  -- 메시지의 주인과 대화의 주인이 반드시 같도록 묶는다.
  foreign key (conversation_id, user_id)
    references public.conversations (id, user_id) on delete cascade
);
create index messages_conversation_created_idx on public.messages (conversation_id, created_at);

-- ───────────────────────── 사용량 ─────────────────────────
create table public.usage_events (
  id                  bigint generated always as identity primary key,
  user_id             uuid not null references auth.users (id) on delete cascade,
  conversation_id     uuid,
  provider            text not null,
  model               text not null,
  tier                text not null,
  input_tokens        integer not null default 0,
  output_tokens       integer not null default 0,
  cache_read_tokens   integer not null default 0,
  cache_write_tokens  integer not null default 0,
  cost_usd            numeric(12, 6),          -- 단가를 모르는 모델이면 null
  latency_ms          integer,
  status              text not null check (status in ('ok', 'error', 'refused', 'cancelled')),
  created_at          timestamptz not null default now()
);
create index usage_events_user_created_idx on public.usage_events (user_id, created_at);

-- ───────────────────────── 권한 ─────────────────────────
revoke all on public.plans, public.profiles, public.conversations, public.messages, public.usage_events from anon;
revoke all on public.plans, public.profiles, public.conversations, public.messages, public.usage_events from authenticated;

grant select on public.plans to authenticated;
grant select on public.profiles to authenticated;
grant update (display_name) on public.profiles to authenticated;   -- plan_id 는 사용자가 못 바꾼다
grant select, insert, update, delete on public.conversations to authenticated;
grant select, insert, delete on public.messages to authenticated;
grant select on public.usage_events to authenticated;              -- 기록은 서버만

alter table public.plans          enable row level security;
alter table public.profiles       enable row level security;
alter table public.conversations  enable row level security;
alter table public.messages       enable row level security;
alter table public.usage_events   enable row level security;

create policy plans_read on public.plans
  for select to authenticated using (true);

create policy profiles_own_read on public.profiles
  for select to authenticated using (id = (select auth.uid()));
create policy profiles_own_update on public.profiles
  for update to authenticated using (id = (select auth.uid())) with check (id = (select auth.uid()));

create policy conversations_own on public.conversations
  for all to authenticated
  using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid()));

create policy messages_own_read on public.messages
  for select to authenticated using (user_id = (select auth.uid()));
create policy messages_own_insert on public.messages
  for insert to authenticated with check (user_id = (select auth.uid()));
create policy messages_own_delete on public.messages
  for delete to authenticated using (user_id = (select auth.uid()));

create policy usage_own_read on public.usage_events
  for select to authenticated using (user_id = (select auth.uid()));
