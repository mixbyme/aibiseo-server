-- 사용자의 Claude·ChatGPT 앱이 "AI 팀"에 붙는 연결(MCP 커넥터)용 OAuth 정보.
-- 모두 서버 전용(service_role). 앱(authenticated)·익명은 읽지도 쓰지도 못한다. 토큰·코드는 해시만 저장한다.

-- 커넥터를 추가한 앱(Claude·ChatGPT)이 스스로 등록한 OAuth 클라이언트 (동적 등록, 비밀값 없음 + PKCE)
create table public.mcp_clients (
  client_id      text primary key,
  client_name    text not null default '' check (length(client_name) <= 100),
  redirect_uris  jsonb not null,
  created_at     timestamptz not null default now()
);

-- 우리 앱에서 받은 연결 코드(10분, 한 번만). 이 코드로 Claude 앱 쪽 계정을 우리 사용자와 묶는다.
create table public.mcp_pair_codes (
  code_hash   text primary key,
  user_id     uuid not null references auth.users (id) on delete cascade,
  expires_at  timestamptz not null,
  used_at     timestamptz
);

-- OAuth 인가 코드(5분, 한 번만)
create table public.mcp_auth_codes (
  code_hash       text primary key,
  client_id       text not null references public.mcp_clients (client_id) on delete cascade,
  user_id         uuid not null references auth.users (id) on delete cascade,
  redirect_uri    text not null,
  code_challenge  text not null,
  expires_at      timestamptz not null,
  used_at         timestamptz
);

-- 발급한 토큰(접근 1시간, 갱신 30일·교체)
create table public.mcp_tokens (
  token_hash  text primary key,
  kind        text not null check (kind in ('access', 'refresh')),
  client_id   text not null references public.mcp_clients (client_id) on delete cascade,
  user_id     uuid not null references auth.users (id) on delete cascade,
  expires_at  timestamptz not null,
  revoked     boolean not null default false,
  created_at  timestamptz not null default now()
);
create index mcp_tokens_user_idx on public.mcp_tokens (user_id);

alter table public.mcp_clients enable row level security;
alter table public.mcp_pair_codes enable row level security;
alter table public.mcp_auth_codes enable row level security;
alter table public.mcp_tokens enable row level security;
revoke all on public.mcp_clients, public.mcp_pair_codes, public.mcp_auth_codes, public.mcp_tokens from anon, authenticated;
