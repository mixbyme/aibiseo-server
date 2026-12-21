-- AI 가 사용자를 대신해 거는 전화(대리 통화).
-- 전화는 서버가 통신 API(Twilio)로 걸고, 사용자는 앱에서 통화 내용(문자 기록)과 결과 요약을 본다.
-- 녹음은 하지 않는다. 기록은 문자(대화 내용)만 저장한다.

alter table public.plans add column daily_ai_call_limit integer not null default 5 check (daily_ai_call_limit >= 0);

create table public.phone_calls (
  id               uuid primary key default gen_random_uuid(),
  user_id          uuid not null references auth.users (id) on delete cascade,
  conversation_id  uuid,
  to_number        text not null check (to_number ~ '^\+[1-9][0-9]{6,14}$'),
  target_name      text not null check (char_length(target_name) between 1 and 60),
  goal             text not null check (char_length(goal) between 1 and 1000),
  caller_name      text check (char_length(caller_name) <= 40),
  status           text not null default 'queued'
                   check (status in ('queued', 'dialing', 'ringing', 'in_progress', 'completed', 'no_answer', 'busy', 'failed', 'canceled')),
  provider_call_id text unique,
  relay_token_hash text not null,
  transcript       jsonb not null default '[]'::jsonb
                   check (jsonb_typeof(transcript) = 'array' and pg_column_size(transcript) <= 200000),
  summary          text check (char_length(summary) <= 2000),
  outcome          text check (outcome in ('success', 'partial', 'failed')),
  duration_sec     integer,
  cost_usd         numeric(10, 6),
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  foreign key (conversation_id, user_id) references public.conversations (id, user_id) on delete set null (conversation_id)
);
create index phone_calls_user_created on public.phone_calls (user_id, created_at desc);

-- 사용자는 자기 통화만 볼 수 있다. 만들기·바꾸기는 서버(service_role)만 한다
-- (전화 걸기는 비용·외부 영향이 있어 서버가 한도·번호 검사를 한 뒤에만 기록한다).
revoke all on public.phone_calls from anon, authenticated;
grant select (id, conversation_id, to_number, target_name, goal, caller_name, status, transcript, summary, outcome,
              duration_sec, created_at, updated_at) on public.phone_calls to authenticated;
alter table public.phone_calls enable row level security;
create policy phone_calls_own_read on public.phone_calls
  for select to authenticated using (user_id = (select auth.uid()));
