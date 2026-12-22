-- 로컬·클라우드 인증 서버: 카카오·애플·휴대폰 번호 로그인. (표를 더하기만 하고 기존 데이터는 그대로 둔다)
alter table auth.identities drop constraint identities_provider_check;
alter table auth.identities add constraint identities_provider_check check (provider in ('google', 'kakao', 'apple', 'phone'));

-- 카카오 로그인 진행 상태(state)와 앱에 돌려주는 1회용 코드. 원문 대신 해시만 두고 10분 안에 지운다.
create table auth.login_attempts (
  token_hash       text primary key,
  kind             text not null check (kind in ('state', 'code')),
  challenge        text not null,
  provider_user_id text,
  name             text,
  expires_at       timestamptz not null
);

-- 휴대폰 인증번호: 번호마다 한 줄. 인증번호는 서버 비밀값으로 만든 해시만 둔다.
create table auth.phone_otps (
  phone       text primary key,
  code_hash   text not null,
  attempts    int not null default 0,
  expires_at  timestamptz not null,
  sent_at     timestamptz not null default now(),
  day         date not null,
  day_count   int not null default 1
);
revoke all on auth.login_attempts, auth.phone_otps from anon, authenticated;
