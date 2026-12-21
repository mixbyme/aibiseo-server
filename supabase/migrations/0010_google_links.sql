-- 구글 계정 연결(지메일·구글 캘린더). 사용자가 구글 화면에서 직접 허용하면 서버가 갱신 토큰을 받아
-- AES-256-GCM 으로 암호화해 저장한다. 앱(authenticated)은 이 표를 전혀 읽거나 쓸 수 없다(서버 전용).
create table public.google_links (
  user_id           uuid primary key references auth.users (id) on delete cascade,
  email             text,
  scopes            text not null default '',
  token_ciphertext  text not null check (length(token_ciphertext) between 20 and 4000),
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);

revoke all on public.google_links from anon, authenticated;
alter table public.google_links enable row level security;
