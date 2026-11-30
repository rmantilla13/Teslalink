-- Where the car is now, in words: the last reverse-geocoded position ({lat, lon, address, at}),
-- looked up by the poller when the car has moved (api/_lib/geocode.ts). Read by the site like
-- the rest of the vehicles row.
alter table public.vehicles add column if not exists latest_place jsonb;
