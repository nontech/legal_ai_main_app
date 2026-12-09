-- Progress of background case analysis and game plan generation.
-- Null means no job has been recorded. Shape (both columns):
-- { status: "running" | "completed" | "failed", step, message, progress (0..1),
--   started_at, updated_at, finished_at, error }
alter table public.cases add column if not exists analysis_job jsonb;
alter table public.cases add column if not exists game_plan_job jsonb;
