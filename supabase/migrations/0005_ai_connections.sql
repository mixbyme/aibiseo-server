-- 사용자 본인 AI 계정 연결 (OpenRouter 한 번 로그인 등).
-- 키는 서버가 AES-256-GCM 으로 암호화해 저장한다. 앱(authenticated)은 키 본문을 절대 읽을 수 없고,
-- 연결 여부·표시용 끝 4자리만 본다. 키 복호화와 사용은 서버(service_role)만 한다.

create table public.user_ai_keys (
  user_id        uuid not null references auth.users (id) on delete cascade,
  provider       text not null check (provider in ('openrouter', 'anthropic', 'openai', 'gemini')),
  key_ciphertext text not null check (length(key_ciphertext) between 20 and 4000),
  key_hint       text not null check (length(key_hint) <= 12),
  external_user_id text,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  primary key (user_id, provider)
);

revoke all on public.user_ai_keys from anon, authenticated;
grant select (user_id, provider, key_hint, created_at, updated_at) on public.user_ai_keys to authenticated;
alter table public.user_ai_keys enable row level security;
create policy user_ai_keys_own_read on public.user_ai_keys
  for select to authenticated using (user_id = (select auth.uid()));

-- 연결 중(브라우저에서 로그인 중)인 1회용 세션. PKCE code_verifier 는 서버만 본다. 10분 뒤 만료.
create table public.ai_connect_sessions (
  state          text primary key check (length(state) between 32 and 128),
  user_id        uuid not null references auth.users (id) on delete cascade,
  provider       text not null check (provider in ('openrouter')),
  code_verifier  text not null check (length(code_verifier) between 43 and 128),
  created_at     timestamptz not null default now(),
  used_at        timestamptz
);
create index ai_connect_sessions_user_idx on public.ai_connect_sessions (user_id, created_at desc);

revoke all on public.ai_connect_sessions from anon, authenticated;
alter table public.ai_connect_sessions enable row level security;
-- authenticated 용 정책 없음: 앱은 이 표를 전혀 읽거나 쓸 수 없다.
