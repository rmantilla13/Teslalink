-- Car controls: signed commands (Tesla's Vehicle Command Protocol through Fleet API).

-- One session per car and domain (2 = vehicle security: locks and closures; 3 = infotainment:
-- everything else), from the car's handshake. Holds no secret: the shared key is derived again
-- from the car's public key and TeslaLink's private key for each command. The counter is spent
-- (written) before each message is sent, under the car's command lock.
create table if not exists public.vehicle_command_sessions (
  vehicle_id bigint not null references public.vehicles (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  domain smallint not null check (domain in (2, 3)),
  vehicle_public_key bytea not null,
  epoch bytea not null,
  counter bigint not null check (counter >= 0 and counter <= 4294967295),
  time_zero_ms bigint not null,
  set_time bigint not null,
  supports_detached boolean not null default false,
  updated_at timestamptz not null default now(),
  primary key (vehicle_id, domain)
);
create index if not exists vehicle_command_sessions_user on public.vehicle_command_sessions (user_id);
alter table public.vehicle_command_sessions enable row level security;
-- No policies: only the service role reaches it.

-- One command at a time per car (the vehicle's security domain needs messages in counter order).
-- A lease, separate from the poller's, so a car being logged mid-drive can still take commands;
-- it expires on its own if a function dies holding it.
alter table public.vehicles add column if not exists command_lock_owner text;
alter table public.vehicles add column if not exists command_lock_until timestamptz;

-- Every command asked for, what happened and how many billed requests it took. The owner can read
-- their own; only the server writes.
create table if not exists public.vehicle_commands (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  vehicle_id bigint not null references public.vehicles (id) on delete cascade,
  command text not null,
  params jsonb,
  requested_at timestamptz not null default now(),
  finished_at timestamptz,
  outcome text not null default 'pending'
    check (outcome in ('pending', 'ok', 'failed', 'maybe', 'not_paired', 'asleep', 'refused', 'error')),
  detail text,
  requests integer not null default 0
);
create index if not exists vehicle_commands_vehicle on public.vehicle_commands (vehicle_id, requested_at desc);
create index if not exists vehicle_commands_user on public.vehicle_commands (user_id);
alter table public.vehicle_commands enable row level security;
drop policy if exists "own commands: read" on public.vehicle_commands;
create policy "own commands: read" on public.vehicle_commands for select to authenticated using (user_id = (select auth.uid()));

-- Signed-command requests are billed in their own category.
alter table public.api_usage add column if not exists command_requests integer not null default 0;
