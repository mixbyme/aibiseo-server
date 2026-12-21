-- 답변과 함께 보여 준 확인 카드(전화·문자·일정·미리 알림 제안)를 저장한다.
-- 대화 기록을 다시 열었을 때도 카드가 보이도록.
alter table public.messages
  add column actions jsonb check (actions is null or (jsonb_typeof(actions) = 'array' and pg_column_size(actions) <= 16384));
