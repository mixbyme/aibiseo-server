-- 앱 자체 업데이트 요청: 사용자가 말하면 GitHub 에서 Claude Code 가 앱 코드를 고치고 새 앱 파일(IPA)을 만든다.
-- 서버 전용(service_role).
create table public.app_update_requests (
  id               uuid primary key default gen_random_uuid(),
  user_id          uuid not null references auth.users (id) on delete cascade,
  conversation_id  uuid,
  request          text not null check (length(request) between 2 and 2000),
  status           text not null default 'queued' check (status in ('queued', 'running', 'success', 'failed')),
  run_id           bigint,
  run_url          text,
  version          text,
  summary          text check (length(summary) <= 2000),
  error            text check (length(error) <= 500),
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);
create index app_update_requests_user_idx on public.app_update_requests (user_id, created_at desc);
alter table public.app_update_requests enable row level security;
revoke all on public.app_update_requests from anon, authenticated;
