-- 로컬 개발 전용: 외부 로그인(구글) 계정 연결. Supabase 의 auth.identities 대역(필요한 열만).
create table auth.identities (
  provider          text not null check (provider in ('google')),
  provider_user_id  text not null check (length(provider_user_id) between 1 and 255),
  user_id           uuid not null references auth.users (id) on delete cascade,
  email             text,
  created_at        timestamptz not null default now(),
  last_sign_in_at   timestamptz not null default now(),
  primary key (provider, provider_user_id)
);
create index identities_user_idx on auth.identities (user_id);
revoke all on auth.identities from anon, authenticated;
