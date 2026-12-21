-- AI 팀 채널에서 시작한 앱 업데이트: 결과를 그 채널에 보고한다.
alter table public.app_update_requests add column project_id uuid references public.projects (id) on delete set null;
