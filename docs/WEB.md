# TeslaLink on the web

Decided 2026-11-29: TeslaLink becomes a web app with a server first, and the iOS app moves
onto the same server afterwards. This replaces the original brief ("everything on iOS, no
server"). The rule against copying TeslaMate code (AGPL-3.0) still holds: the server runs our
own logic, ported from the Swift core.

```
                    ┌──────────────── Vercel (project root: web/) ────────────────┐
  Browser ── HTTPS ─┤  Static site: Vite + React (Car · Drives · Charging ·        │
  (and later the    │  Insights · Settings), design tokens from design/tokens.json │
   iOS app)         │                                                              │
                    │  Functions (web/api):                                        │
                    │    /api/tesla/connect, /api/tesla/callback  Tesla sign-in    │
                    │    /api/cron/poll  every minute (Vercel cron, CRON_SECRET)   │
                    │      └─ core: VehicleLogger → state machine → summarizers    │
                    └───────────────┬──────────────────────────────┬──────────────┘
                                    │ service role                  │ read-only
                                    ▼                               ▼
                  Supabase: Postgres + Auth (RLS on every table)   Tesla Fleet API
```

## Pieces

- **`web/src/core/`**: the Swift core (`Packages/TeslaLinkCore`) ported to TypeScript: models,
  state machine, logger with checkpoints, summarizers, analytics, demo data, Fleet API client
  and auth. Plain TypeScript that runs in Node (the poller) and the browser (demo mode).
- **`web/src/`**: the site. Screens follow the design canvas (iPad artboard on wide screens,
  iPhone artboards on narrow ones). Data comes through one `DataSource` interface with two
  implementations: the demo source (core logic on generated history, in the browser) and the
  live source (Supabase, scoped by row-level security).
- **`web/supabase/migrations/`**: the schema. Every table has `user_id` and row-level security,
  so the iOS app can later read the same rows with the user's session. Logged data is written
  only by the server (service role). Tesla tokens are encrypted by the app and sit in a table
  with RLS on and no policies, so only the service role can read them.
- **`web/api/`**: Vercel functions: Tesla sign-in (server-side code exchange with the client
  secret) and the poller.

## The poller and what it costs

Tesla bills every Fleet API request that returns a status below 500, including "asleep"
(408) answers: **$0.002 per data request**, **$0.02 per wake**, with a **$10 monthly credit**
per developer account (developer.tesla.com, checked 2026-11-29). Polling one car once a
minute around the clock would cost about $86 a month, so the poller is careful:

- It runs every minute but only touches cars whose `next_poll_at` is due, under a per-car
  lease so overlapping runs never poll the same car twice.
- It checks the car's state with the vehicle endpoint first and calls `vehicle_data` only when
  the car is online. It **never wakes the car**.
- Cadence follows the iOS logger's defaults: frequent while driving or charging, then it stops
  asking an idle car for data so the car can fall asleep, and only checks occasionally while
  it sleeps.
- Every request is counted per car per day (`api_usage`), so Settings can show the month's cost.

Rough monthly cost per car at the defaults (to be confirmed once the vehicle endpoint's
pricing category is known; assumes every call is a billed data request):

| Activity | Cadence | Requests | Cost |
|---|---|---|---|
| Idle checks | every 15 min, 24 h | ~2,900 | ~$5.80 |
| Driving 1 h a day | every 15 s | ~7,200 | ~$14.40 |
| Charging 2 h, 4 days a week | every 60 s | ~2,100 | ~$4.20 |
| Sentry keeping it awake at home, 12 h a day | every 15 min | ~1,400 | ~$2.90 |
| **Total** | | **~13,600** | **~$27, minus the $10 credit** |

These are the server's defaults (`SERVER_DEFAULTS` in `web/api/cron/poll.ts`), sparser than the
iOS logger's: checking a sleeping car every 2 minutes, as the iOS defaults do, would cost about
$43 a month on its own. Each person can override any interval in `user_settings.logger_settings`.

Known limit: a drive that starts while the car is asleep is picked up late, by up to the idle
check interval. Tesla's Fleet Telemetry (streaming, about $0.007 per car-hour) fixes that and
costs less, but needs a long-running server of its own; the logger takes snapshots from any
source, so telemetry can feed it later without a rewrite.

## Running it

```bash
cd web
npm install
npm run dev        # the site on http://localhost:5317, with a demo car (no account needed)
npm test           # core tests (ported from the Swift core) and the photo picker
npm run typecheck
```

TeslaLink keeps to itself so it doesn't collide with the owner's other projects: its own dev
ports (5317, and 5318 for `npm run preview`; Vite's default 5173 belongs to other projects), its
own `teslalink.*` browser storage keys, and its own Supabase project.

## Car photos

The Car screen shows a photo of the car's model: Model S, Model 3 (2017–2023 and 2024 on),
Model X, Model Y (2020–2024 and 2025 on) and Cybertruck. Anything else (an unrecognised model,
or a photo that fails to load) gets the drawn steel render from the design. The photos are
openly licensed from Wikimedia Commons (six CC0, the Model X CC BY-SA 4.0). They were cut out
locally with macOS Vision, turned to face left and saved as 1000 px WebP in
`web/public/vehicles/`, 45–80 KB each.

- `web/src/ui/vehiclePhotos.ts` is the record of each photo's source, author, licence and
  changes. Settings › Photo credits shows it, which is the attribution the Model X's licence
  asks for. `web/public/vehicles/CREDITS.md` repeats it, and a test fails if the two disagree or
  a file's size doesn't match.
- The model comes from `vehicle_config.car_type`, or the VIN's 4th character. The generation
  comes from the wheel name when it's recognised, otherwise the model year (VIN position 10).
  The newer wheel names (Photon, Nova, Crossflow, Helix) haven't been seen in a real API response
  yet.
- The photos show the model, not the car's own paint.

## Setting up the live site (owner)

1. **Supabase**: done on 2026-11-29. TeslaLink has its own project, `teslalink` (ref
   `zqksvtegntkwmylqzsud`, us-east-2, `https://zqksvtegntkwmylqzsud.supabase.co`, $10 a month),
   with both migrations in `web/supabase/migrations` applied. Still to do: in Authentication ›
   URL configuration, set the Site URL to `https://<domain>` and add it to the redirect URLs, or
   email sign-in won't come back to the site. After you've signed in once, turn off "Allow new
   users to sign up".
2. **Vercel**: done on 2026-11-29. TeslaLink has its own project, `teslalink` (in Ricky's
   Projects), live at https://teslalink.vercel.app. It's deployed from this folder with the CLI
   (`cd web && vercel deploy --prod`), not from Git yet, and it has no environment variables, so
   it shows the demo only. The minute-by-minute poller is scheduled, but it answers 401 and does
   nothing until `CRON_SECRET` is set. Once the web app is committed, `vercel git connect` (root
   directory `web`) would deploy every push. The domain matters: Tesla's partner registration is
   tied to it, and moving to another domain later means registering again. If the app gets a new
   name (step 3), add a matching domain before registering.
3. **Tesla developer app** (developer.tesla.com). First, the name: the Fleet API Agreement
   (§ 7, version of March 21, 2025) doesn't allow "Tesla", a Tesla trademark or a Tesla model
   name in an application's name, so the app needs a new name before it's registered. The same
   agreement grants no use of Tesla's branding or images outside plain-text compatibility
   statements (§§ 7, 14.3, 14.4). That's why the site doesn't use Tesla's configurator renders,
   which the iOS app still does. Then set the allowed origin to `https://<domain>`, the redirect
   URI `https://<domain>/api/tesla/callback`, scopes Vehicle Information and Vehicle Location.
   Generate the key pair with `scripts/register-partner.sh`; the public key is served at
   `https://<domain>/.well-known/appspecific/com.tesla.3p.public-key.pem`, then register the
   domain once per region.
4. **Secrets**, entered by the owner (Vercel dashboard or `vercel env add`):
   - `TESLA_CLIENT_ID`, `TESLA_CLIENT_SECRET`
   - `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` (server) and `VITE_SUPABASE_URL`,
     `VITE_SUPABASE_ANON_KEY` (built into the site), or the Supabase–Vercel integration
   - `TOKEN_ENCRYPTION_KEY`: 32 random bytes, base64 (`openssl rand -base64 32`)
   - `CRON_SECRET`: any long random string; Vercel sends it to the poller
   - `PUBLIC_ORIGIN`: `https://<domain>`
   - `OWNER_EMAILS`: the emails allowed to link Tesla accounts. Every linked car is polled on
     the owner's Tesla developer account, which bills per request, so nobody else may link.
5. **First deploy** is the first real test of the server: the functions' imports of `src/core`
   (with `.js` extensions) and their web-standard `GET`/`POST` handlers only prove themselves
   on Vercel. Then sign in, connect the Tesla account, and watch Settings › logging cost and
   the Car screen over the next few minutes.

## Status (2026-11-29)

Done:
- **Core port**: the whole Swift core in `web/src/core/` (models, state machine, logger with
  JSON checkpoints, summarizers, analytics, demo data, Fleet API client and auth, account
  linking). 39 tests, ported from the Swift suite plus web-only ones (a refresh saves the new
  token before anyone uses it; error statuses map to typed codes; the machine survives a JSON
  round trip). Deliberate differences from the Swift: parked drain calls a stop's sleep share
  unknown when no state record covers it; the logger reports expired tokens and wrong regions to
  its caller instead of retrying forever; tariff prices take an explicit time zone.
- **Site**: Car, Drives and drive detail (route map coloured by speed, speed / power /
  elevation charts), Charging, charge detail and live charging (power curve, battery with the
  limit line, off-peak bands), Insights (distance, efficiency vs temperature, battery health,
  parked drain), Settings (units, Night / Daylight / system theme, places with prices and an
  off-peak window, JSON export). Wide screens follow the iPad artboard, phones the iPhone ones.
  Checked in a browser in demo mode, both themes, desktop and phone widths.
- **Demo**: 45 days of generated history plus a car charging at home now, replayed through the
  real logger in the browser.
- **Server code**: schema with RLS, Postgres store, Tesla sign-in (connect / callback with the
  region and same-user checks), accounts, disconnect, per-car pause, settings, and the cron
  poller with leases, the refresh lock and per-car request counting. `npm run build` passes.
- **Supabase**: TeslaLink's own project with the schema and the foreign-key indexes the
  performance advisor asked for.
- **Car photos** for every current model and both Model 3 and Model Y generations, credited in
  Settings (see Car photos above).
- **Live demo** at https://teslalink.vercel.app, checked 2026-11-29: the pages, photos, maps and
  charts load, and the functions answer (401 without a sign-in or the cron secret).

Not done or not verified:
- The server has **never run** for real: the functions are deployed without secrets, and the
  Supabase project has the schema but nothing has written to it, so the Postgres store's
  queries, sign-in and the poller are type-checked only.
- Vercel's function build logs harmless TypeScript notes (it can't find the `node` and
  `vite/client` type packages while checking `api/`); the functions build and run anyway.
- A real Tesla account and car: decoding is tested against the hand-written sample only.
- Street addresses for places that aren't named geofences (the iOS app used Apple's geocoder;
  the server would need a geocoding service, which sends coordinates to a third party).
- The vehicle endpoint's pricing category (it sets the cost of the sleep checks).
- Pausing logging per car works from Settings › Tesla accounts, but changing the polling
  intervals still means editing `user_settings.logger_settings` by hand; there's no screen yet.
- The iOS app still logs on its own; moving it onto this server comes after the web.
