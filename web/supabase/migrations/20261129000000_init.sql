-- TeslaLink's server schema: what the poller logs, scoped to each signed-in user.
-- Mirrors the Swift core's LogModels (Packages/TeslaLinkCore/Sources/TeslaLinkCore/Domain) and
-- web/src/core/models.ts. Metric units throughout; the apps convert for display.
--
-- Access model:
--   * Every row carries user_id, and row-level security limits people to their own rows.
--   * Logged data (vehicles, drives, positions, charges...) is read-only to people; only the
--     server (service role, which bypasses RLS) writes it.
--   * People edit their own places (geofences) and display settings.
--   * Tesla tokens live in tesla_tokens with RLS on and no policies at all: only the service
--     role can read them, and they are encrypted by the app before they get here.

-- MARK: People and Tesla accounts

create table public.user_settings (
  user_id uuid primary key references auth.users (id) on delete cascade,
  units text not null default 'metric' check (units in ('metric', 'imperial')),
  -- IANA zone for time-of-use prices and day boundaries (the server runs in UTC).
  time_zone text not null default 'UTC',
  -- LoggerSettings overrides (polling cadence, sleep windows). Empty = the core's defaults.
  logger_settings jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.tesla_accounts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  -- Tesla's stable user id (the token's sub claim). Reconnecting must match it.
  subject text,
  region text not null check (region in ('na', 'eu', 'cn')),
  email text,
  name text,
  status text not null default 'connected' check (status in ('connected', 'needs_reconnect', 'problem')),
  status_detail text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, subject)
);

-- Server-only. Tokens are AES-GCM encrypted by the app (TOKEN_ENCRYPTION_KEY), never plain text.
create table public.tesla_tokens (
  account_id uuid primary key references public.tesla_accounts (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  access_token text not null,
  refresh_token text not null,
  expires_at timestamptz not null,
  -- Tesla refresh tokens are single-use: one refresher at a time holds this lease.
  refresh_lock_until timestamptz,
  updated_at timestamptz not null default now()
);

-- One-time PKCE state for the Tesla sign-in round trip. Server-only.
create table public.oauth_states (
  state text primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  code_verifier text not null,
  region text not null check (region in ('na', 'eu', 'cn')),
  reconnect_account_id uuid references public.tesla_accounts (id) on delete cascade,
  created_at timestamptz not null default now()
);

-- MARK: Vehicles and the poller's bookkeeping

create table public.vehicles (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  account_id uuid references public.tesla_accounts (id) on delete set null,
  vin text not null,
  tesla_id bigint,
  display_name text not null,
  config jsonb,
  efficiency_kwh_per_km double precision,
  -- Polling: the cron only touches vehicles whose next_poll_at is due, under a lease.
  polling_enabled boolean not null default true,
  next_poll_at timestamptz not null default now(),
  lease_until timestamptz,
  lease_owner text,
  -- The logger's checkpoint (state machine + open sessions), restored by every cron run.
  logger_checkpoint jsonb,
  -- What the dashboard shows between polls.
  latest_state text,
  latest_snapshot jsonb,
  last_seen_at timestamptz,
  sleep_blocker text,
  poll_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, vin)
);
create index vehicles_due on public.vehicles (next_poll_at) where polling_enabled;

-- Tesla Fleet API calls per vehicle per day, to show what logging costs.
create table public.api_usage (
  user_id uuid not null references auth.users (id) on delete cascade,
  vehicle_id bigint not null references public.vehicles (id) on delete cascade,
  day date not null,
  data_requests integer not null default 0,
  wake_requests integer not null default 0,
  primary key (vehicle_id, day)
);

-- MARK: Places

create table public.geofences (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  name text not null check (length(name) between 1 and 80),
  latitude double precision not null check (latitude between -90 and 90),
  longitude double precision not null check (longitude between -180 and 180),
  radius_m double precision not null default 50 check (radius_m between 10 and 5000),
  tariff jsonb,
  created_at timestamptz not null default now()
);
create index geofences_user on public.geofences (user_id);

-- MARK: Logged history

create table public.drives (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  vehicle_id bigint not null references public.vehicles (id) on delete cascade,
  start_date timestamptz not null,
  end_date timestamptz,
  start_latitude double precision,
  start_longitude double precision,
  end_latitude double precision,
  end_longitude double precision,
  start_address text,
  end_address text,
  start_geofence_id bigint references public.geofences (id) on delete set null,
  end_geofence_id bigint references public.geofences (id) on delete set null,
  distance_km double precision,
  duration_min double precision,
  start_odometer_km double precision,
  end_odometer_km double precision,
  start_battery_level smallint,
  end_battery_level smallint,
  start_rated_range_km double precision,
  end_rated_range_km double precision,
  speed_max_kmh double precision,
  power_max_kw double precision,
  power_min_kw double precision,
  ascent_m double precision,
  descent_m double precision,
  outside_temp_avg_c double precision,
  inside_temp_avg_c double precision,
  energy_used_kwh double precision,
  is_inferred boolean not null default false,
  route_preview jsonb
);
create index drives_vehicle_start on public.drives (vehicle_id, start_date desc);
create index drives_user on public.drives (user_id);

create table public.positions (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  vehicle_id bigint not null references public.vehicles (id) on delete cascade,
  drive_id bigint references public.drives (id) on delete set null,
  ts timestamptz not null,
  latitude double precision not null,
  longitude double precision not null,
  elevation_m double precision,
  speed_kmh double precision,
  power_kw double precision,
  odometer_km double precision,
  battery_level smallint,
  rated_range_km double precision,
  outside_temp_c double precision,
  inside_temp_c double precision,
  source text not null default 'vehicle' check (source in ('vehicle', 'phone', 'inferred'))
);
create index positions_vehicle_ts on public.positions (vehicle_id, ts);
create index positions_drive_ts on public.positions (drive_id, ts) where drive_id is not null;
create index positions_user on public.positions (user_id);

create table public.charges (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  vehicle_id bigint not null references public.vehicles (id) on delete cascade,
  start_date timestamptz not null,
  end_date timestamptz,
  latitude double precision,
  longitude double precision,
  address text,
  geofence_id bigint references public.geofences (id) on delete set null,
  start_battery_level smallint,
  end_battery_level smallint,
  start_rated_range_km double precision,
  end_rated_range_km double precision,
  start_ideal_range_km double precision,
  end_ideal_range_km double precision,
  energy_added_kwh double precision,
  energy_used_kwh double precision,
  power_max_kw double precision,
  duration_min double precision,
  outside_temp_avg_c double precision,
  fast_charger_type text,
  cost double precision,
  sample_count integer not null default 0
);
create index charges_vehicle_start on public.charges (vehicle_id, start_date desc);
create index charges_user on public.charges (user_id);

create table public.charge_samples (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  charge_id bigint not null references public.charges (id) on delete cascade,
  ts timestamptz not null,
  battery_level smallint,
  usable_battery_level smallint,
  rated_range_km double precision,
  ideal_range_km double precision,
  charge_energy_added_kwh double precision,
  charger_power_kw double precision,
  charger_voltage double precision,
  charger_actual_current double precision,
  charger_phases smallint,
  outside_temp_c double precision,
  fast_charger_type text
);
create index charge_samples_charge_ts on public.charge_samples (charge_id, ts);
create index charge_samples_user on public.charge_samples (user_id);

create table public.states (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  vehicle_id bigint not null references public.vehicles (id) on delete cascade,
  kind text not null check (kind in ('online', 'asleep', 'offline', 'driving', 'charging', 'updating', 'suspended')),
  start_date timestamptz not null,
  end_date timestamptz
);
create index states_vehicle_start on public.states (vehicle_id, start_date);
create index states_user on public.states (user_id);

create table public.software_updates (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  vehicle_id bigint not null references public.vehicles (id) on delete cascade,
  version text not null,
  start_date timestamptz not null,
  end_date timestamptz
);
create index software_updates_vehicle on public.software_updates (vehicle_id, start_date);

-- Key-value store behind the core LogStore's settings get/set (per user).
create table public.store_kv (
  user_id uuid not null references auth.users (id) on delete cascade,
  key text not null,
  value jsonb,
  updated_at timestamptz not null default now(),
  primary key (user_id, key)
);

-- MARK: Row-level security

alter table public.user_settings enable row level security;
alter table public.tesla_accounts enable row level security;
alter table public.tesla_tokens enable row level security;
alter table public.oauth_states enable row level security;
alter table public.vehicles enable row level security;
alter table public.api_usage enable row level security;
alter table public.geofences enable row level security;
alter table public.drives enable row level security;
alter table public.positions enable row level security;
alter table public.charges enable row level security;
alter table public.charge_samples enable row level security;
alter table public.states enable row level security;
alter table public.software_updates enable row level security;
alter table public.store_kv enable row level security;

-- tesla_tokens, oauth_states and store_kv: no policies. Only the service role reaches them.

create policy "own settings: read" on public.user_settings for select to authenticated using (user_id = (select auth.uid()));
create policy "own settings: create" on public.user_settings for insert to authenticated with check (user_id = (select auth.uid()));
create policy "own settings: change" on public.user_settings for update to authenticated using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

create policy "own places: read" on public.geofences for select to authenticated using (user_id = (select auth.uid()));
create policy "own places: create" on public.geofences for insert to authenticated with check (user_id = (select auth.uid()));
create policy "own places: change" on public.geofences for update to authenticated using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy "own places: delete" on public.geofences for delete to authenticated using (user_id = (select auth.uid()));

create policy "own accounts: read" on public.tesla_accounts for select to authenticated using (user_id = (select auth.uid()));
create policy "own vehicles: read" on public.vehicles for select to authenticated using (user_id = (select auth.uid()));
create policy "own usage: read" on public.api_usage for select to authenticated using (user_id = (select auth.uid()));
create policy "own drives: read" on public.drives for select to authenticated using (user_id = (select auth.uid()));
create policy "own positions: read" on public.positions for select to authenticated using (user_id = (select auth.uid()));
create policy "own charges: read" on public.charges for select to authenticated using (user_id = (select auth.uid()));
create policy "own samples: read" on public.charge_samples for select to authenticated using (user_id = (select auth.uid()));
create policy "own states: read" on public.states for select to authenticated using (user_id = (select auth.uid()));
create policy "own updates: read" on public.software_updates for select to authenticated using (user_id = (select auth.uid()));

-- Vehicles expose the poller's bookkeeping columns to their owner too; the checkpoint and lease
-- are harmless but noisy, so the app selects only what it shows.

-- MARK: Live updates
-- The site refreshes when the poller writes a new snapshot or session (RLS applies to realtime).
alter publication supabase_realtime add table public.vehicles, public.drives, public.charges;
