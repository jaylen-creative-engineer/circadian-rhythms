-- Track outbound wake-up notifications to external wellness assistants.
-- One notification per user per America/New_York calendar date.

create table if not exists wake_up_notifications (
  id              uuid primary key default gen_random_uuid(),
  user_id         uuid not null references app_users(id) on delete cascade,
  date_ny         date not null, -- America/New_York calendar date
  sleep_record_id uuid references sleep_records(id) on delete set null,
  notified_at     timestamptz not null default now(),
  response_status int,
  response_body   text,
  unique(user_id, date_ny)
);

create index if not exists wake_up_notifications_user_date_idx
  on wake_up_notifications (user_id, date_ny desc);

alter table wake_up_notifications enable row level security;
