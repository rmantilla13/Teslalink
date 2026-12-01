-- Fleet API requests Tesla doesn't charge for (connection checks while a car sleeps, the vehicle
-- list, release notes, fleet_status), counted apart from the billed readings in data_requests so
-- Settings can show both without pricing the free ones. Rows from before this column counted
-- every request as a billed reading.
alter table public.api_usage add column if not exists free_requests integer not null default 0;
