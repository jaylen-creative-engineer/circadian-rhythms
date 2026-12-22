-- Add WHOOP recovery and sleep-debt fields used by the prediction engine.
-- Safe to re-run: columns are added only when missing.

alter table public.sleep_records
  add column if not exists recovery_score int,
  add column if not exists sleep_debt_millis bigint,
  add column if not exists sleep_need_baseline_millis bigint;
