-- 주기적 감시: 중고 매물(중고나라)·상품 가격·페이지 글자를 서버가 정해진 간격으로 확인한다.
-- 사용자는 자기 것만 보고 고치고 지울 수 있다. 확인 결과(watch_hits)는 서버만 쓴다.
create table public.watches (
  id             uuid primary key default gen_random_uuid(),
  user_id        uuid not null references auth.users (id) on delete cascade,
  kind           text not null check (kind in ('joongna', 'price', 'text')),
  title          text not null check (length(title) between 1 and 80),
  params         jsonb not null check (jsonb_typeof(params) = 'object' and pg_column_size(params) <= 4096),
  state          jsonb not null default '{}'::jsonb check (pg_column_size(state) <= 4096),
  status         text not null default 'active' check (status in ('active', 'paused')),
  error          text check (length(error) <= 300),
  fails          integer not null default 0,
  checked_at     timestamptz,
  next_check_at  timestamptz not null default now(),
  created_at     timestamptz not null default now()
);
create index watches_due_idx on public.watches (next_check_at) where status = 'active';
create index watches_user_idx on public.watches (user_id, created_at desc);

create table public.watch_hits (
  id          uuid primary key default gen_random_uuid(),
  watch_id    uuid not null references public.watches (id) on delete cascade,
  user_id     uuid not null references auth.users (id) on delete cascade,
  title       text not null check (length(title) between 1 and 200),
  detail      text not null default '' check (length(detail) <= 300),
  url         text not null check (length(url) <= 2000),
  seen        boolean not null default false,
  created_at  timestamptz not null default now()
);
create index watch_hits_user_idx on public.watch_hits (user_id, created_at desc);

alter table public.watches enable row level security;
alter table public.watch_hits enable row level security;
revoke all on public.watches, public.watch_hits from anon, authenticated;
grant select, delete on public.watches to authenticated;
grant update (status, fails, error, next_check_at) on public.watches to authenticated;   -- 만들기는 서버만(개수 제한)
grant select on public.watch_hits to authenticated;
grant update (seen) on public.watch_hits to authenticated;
create policy watches_own on public.watches for all to authenticated using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy watch_hits_read on public.watch_hits for select to authenticated using (user_id = (select auth.uid()));
create policy watch_hits_seen on public.watch_hits for update to authenticated using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
