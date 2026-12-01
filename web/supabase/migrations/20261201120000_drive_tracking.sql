-- How a drive was pieced together, so the site can say which figures are estimates.
--
-- start_estimated: the drive was first seen already moving (the car is read every 15 minutes
-- while parked), so its start time, place and odometer come from the last parked reading, with
-- the departure estimated from the distance missed. Its first position has source 'inferred'.
--
-- energy_estimated: energy used rests on an estimate: a model's typical consumption per rated km
-- (until the car has learned its own from charges), or a start battery reading extrapolated from
-- the rest of the drive.
--
-- Both default to false, so existing rows and older clients (the TestFlight build doesn't know
-- these columns) are unaffected. The poller writes both on every drive save, so this must be
-- applied before the code that writes them is deployed.

alter table public.drives add column if not exists start_estimated boolean not null default false;
alter table public.drives add column if not exists energy_estimated boolean not null default false;
