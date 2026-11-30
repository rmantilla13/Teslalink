-- Indexes for foreign keys the Supabase performance advisor flagged: the ones the app filters on
-- (api_usage by user, vehicles by account) and the ones cascades and set-nulls walk when a user,
-- account or place is deleted.
create index api_usage_user on public.api_usage (user_id, day);
create index vehicles_account on public.vehicles (account_id);
create index drives_start_geofence on public.drives (start_geofence_id) where start_geofence_id is not null;
create index drives_end_geofence on public.drives (end_geofence_id) where end_geofence_id is not null;
create index charges_geofence on public.charges (geofence_id) where geofence_id is not null;
create index oauth_states_user on public.oauth_states (user_id);
create index oauth_states_reconnect on public.oauth_states (reconnect_account_id) where reconnect_account_id is not null;
create index software_updates_user on public.software_updates (user_id);
create index tesla_tokens_user on public.tesla_tokens (user_id);
