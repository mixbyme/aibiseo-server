-- AI 팀 채널: 사용자가 만들 것을 요청하면 여러 AI(팀원)가 한 채널에서 협력해 실제 파일을 만든다.
-- 앱(authenticated)은 자기 것만 읽는다. 쓰기는 서버(service_role)가 사용자 id 를 확인한 뒤에만 한다.

-- 사용자별 AI 팀원 (지시서 7단계: 이름·담당 AI·역할·전문분야·지침·우선순위·검토 권한·사용 여부)
create table public.team_agents (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid not null references auth.users (id) on delete cascade,
  name          text not null check (length(name) between 1 and 30),
  family        text not null check (family in ('claude', 'gpt', 'gemini', 'auto')),
  role          text not null check (role in ('leader', 'developer', 'reviewer', 'designer', 'writer', 'researcher')),
  specialty     text not null default '' check (length(specialty) <= 200),
  instructions  text not null default '' check (length(instructions) <= 2000),
  color         text not null default 'blue' check (length(color) <= 20),
  priority      integer not null default 100,
  can_review    boolean not null default false,
  enabled       boolean not null default true,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
create index team_agents_user_idx on public.team_agents (user_id, priority);

-- 프로젝트 = 채널 하나
create table public.projects (
  id             uuid primary key default gen_random_uuid(),
  user_id        uuid not null references auth.users (id) on delete cascade,
  title          text not null check (length(title) between 1 and 80),
  request        text not null check (length(request) between 1 and 4000),
  kind           text not null default 'unknown' check (kind in ('unknown', 'answer', 'website', 'app', 'document', 'code')),
  status         text not null default 'queued' check (status in ('queued', 'running', 'done', 'failed', 'stopped')),
  phase          text not null default '' check (length(phase) <= 40),
  active_agent   text check (length(active_agent) <= 30),
  ai_calls       integer not null default 0,
  cost_usd       numeric(12, 6) not null default 0,
  preview_token  text not null unique check (length(preview_token) >= 32),
  error          text check (length(error) <= 500),
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now()
);
create index projects_user_idx on public.projects (user_id, updated_at desc);

-- 채널 메시지 (사용자, AI 팀원, 시스템)
create table public.project_messages (
  id            bigint generated always as identity primary key,
  project_id    uuid not null references public.projects (id) on delete cascade,
  user_id       uuid not null references auth.users (id) on delete cascade,
  author_kind   text not null check (author_kind in ('user', 'agent', 'system')),
  agent_id      uuid references public.team_agents (id) on delete set null,
  author_name   text not null check (length(author_name) <= 40),
  author_role   text check (length(author_role) <= 20),
  model         text check (length(model) <= 120),
  kind          text not null default 'chat' check (kind in ('chat', 'plan', 'files', 'review', 'status', 'result', 'error')),
  content       text not null check (length(content) <= 20000),
  data          jsonb,
  created_at    timestamptz not null default now()
);
create index project_messages_project_idx on public.project_messages (project_id, id);

-- 결과물 파일 (실제 파일). 미리보기 주소: /p/<preview_token>/<path>
create table public.project_files (
  project_id    uuid not null references public.projects (id) on delete cascade,
  user_id       uuid not null references auth.users (id) on delete cascade,
  path          text not null check (path ~ '^[A-Za-z0-9_][A-Za-z0-9_./-]{0,119}$' and path !~ '\.\.'),
  content       text not null check (length(content) <= 300000),
  version       integer not null default 1,
  author_name   text check (length(author_name) <= 40),
  updated_at    timestamptz not null default now(),
  primary key (project_id, path)
);

revoke all on public.team_agents, public.projects, public.project_messages, public.project_files from anon, authenticated;
grant select on public.team_agents, public.project_messages, public.project_files to authenticated;
grant select (id, user_id, title, request, kind, status, phase, active_agent, ai_calls, cost_usd, error, created_at, updated_at)
  on public.projects to authenticated;   -- preview_token 은 서버가 필요할 때만 알려 준다

alter table public.team_agents      enable row level security;
alter table public.projects         enable row level security;
alter table public.project_messages enable row level security;
alter table public.project_files    enable row level security;

create policy team_agents_own on public.team_agents for select to authenticated using (user_id = (select auth.uid()));
create policy projects_own on public.projects for select to authenticated using (user_id = (select auth.uid()));
create policy project_messages_own on public.project_messages for select to authenticated using (user_id = (select auth.uid()));
create policy project_files_own on public.project_files for select to authenticated using (user_id = (select auth.uid()));
