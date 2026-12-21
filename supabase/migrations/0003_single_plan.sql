-- 구독(무료/프로) 구분을 없앤다. 모든 사용자는 같은 '기본' 사용 한도를 쓴다.
-- 한도 자체(하루 횟수·월 비용)는 AI 비용을 지키기 위해 그대로 둔다.
-- 나중에 구독을 다시 붙일 때는 plans 에 행을 추가하고 profiles.plan_id 를 바꾸면 된다.

insert into public.plans (id, name, monthly_cost_limit_usd, daily_request_limit, allowed_tiers)
values ('basic', '기본', 1.00, 100, array['light', 'standard', 'heavy'])
on conflict (id) do update
  set name = excluded.name,
      monthly_cost_limit_usd = excluded.monthly_cost_limit_usd,
      daily_request_limit = excluded.daily_request_limit,
      allowed_tiers = excluded.allowed_tiers;

alter table public.profiles alter column plan_id set default 'basic';
update public.profiles set plan_id = 'basic' where plan_id <> 'basic';
delete from public.plans where id <> 'basic';
