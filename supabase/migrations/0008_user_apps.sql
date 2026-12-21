-- "내 기능": 사용자가 말하면 AI 가 만들어 앱 안에 바로 추가되는 작은 기능(한 장짜리 HTML).
-- 모두 서버 전용(service_role)이다. 서버가 사용자 id 를 확인한 뒤에만 읽고 쓴다.

create table public.user_apps (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null references auth.users (id) on delete cascade,
  name         text not null check (length(name) between 1 and 30),
  icon         text not null default '✨' check (length(icon) <= 8),
  status       text not null default 'building' check (status in ('building', 'ready', 'error')),
  error        text check (length(error) <= 300),
  version      integer not null default 0,
  html         text check (length(html) <= 400000),
  data         jsonb not null default '{}'::jsonb,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);
create index user_apps_user_idx on public.user_apps (user_id, updated_at desc);

-- 버전 기록(되돌리기용). 요청 문장과 그때의 HTML.
create table public.user_app_versions (
  app_id      uuid not null references public.user_apps (id) on delete cascade,
  version     integer not null,
  request     text not null check (length(request) <= 2000),
  html        text not null check (length(html) <= 400000),
  created_at  timestamptz not null default now(),
  primary key (app_id, version)
);

alter table public.user_apps enable row level security;
alter table public.user_app_versions enable row level security;
revoke all on public.user_apps, public.user_app_versions from anon, authenticated;
