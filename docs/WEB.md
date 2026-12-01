# FZERO on the web

**The site is now called FZERO**, after the owner's wordmark (until then it was TeslaLink, and the
iOS app VoltLink; both are FZERO now, which also keeps "Tesla" out of the name, see the Tesla
developer app step below). The FZERO wordmark replaces the old steel-wedge logo in the site's
headers (`web/src/ui/Brand.tsx`), and the F over the light bar is the favicon and
apple-touch-icon. Internal names keep "teslalink": the repository, the Xcode target, the bundle
id, the `teslalink://` scheme, the `teslalink.*` storage keys and the Supabase and Vercel
projects. The history below uses the names of its time.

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
  state machine, logger with checkpoints, summarizers, analytics, Fleet API client and auth, and
  a simulated car that only the tests use. Plain TypeScript that runs in Node (the poller) and
  the browser.
- **`web/src/`**: the site. Screens follow the design canvas (iPad artboard on wide screens,
  iPhone artboards on narrow ones). Data comes through one `DataSource` interface, implemented by
  the live source: what the server logged, read from Supabase with the signed-in user's session
  and scoped by row-level security. There's no demo: the site shows real cars only.
- **`web/supabase/migrations/`**: the schema. Every table has `user_id` and row-level security,
  so the iOS app can later read the same rows with the user's session. Logged data is written
  only by the server (service role). Tesla tokens are encrypted by the app and sit in a table
  with RLS on and no policies, so only the service role can read them.
- **`web/api/`**: Vercel functions: Tesla sign-in (server-side code exchange with the client
  secret), the poller and Refresh now (sharing `_lib/poller.ts`), checking an account for new
  cars and for TeslaLink's virtual key, nearby chargers and release notes on request, waking a
  car when the owner asks, and the owner's setup (which settings are missing, and registering
  the site with Tesla).

## The poller and what it costs

Tesla prices Fleet API requests by endpoint (developer.tesla.com, checked 2026-12-01). On a
billed endpoint every answer below status 500 is billed, "asleep" (408) answers included:
**$0.002 per reading** (`vehicle_data`, `nearby_charging_sites`, `specs`), **$0.02 per wake**
(`wake_up`) and **$0.001 per signed command message**. Endpoints Tesla lists without a pricing
category are **free**: the vehicle list, one vehicle's connection state (`GET
/api/1/vehicles/{vin}`, what the poller checks a sleeping car with), `vehicle_data_cached`,
`release_notes`, `fleet_status`, `fleet_telemetry_config*`, `/products` and `/users/*`. The
**$10 monthly credit is per developer account**, so one credit covers every car the site polls
(they're all on the owner's developer account), not each car. Reading one car once a minute
around the clock would still cost about $86 a month, so the poller is careful:

- It runs every minute but only touches cars whose `next_poll_at` is due (or due within 15 s,
  which the run waits for, so a car due just after a run starts isn't a minute late), under a
  per-car lease so overlapping runs never poll the same car twice.
- It checks the car's state with the vehicle endpoint first (free) and calls `vehicle_data` only
  when the car is online. When Tesla lists the car as online but `vehicle_data` doesn't come (still
  connecting, a weak signal), it waits a minute before asking again instead of retrying at once. It **never wakes the car** on its own; only the owner's Wake button does.
- Cadence follows the iOS logger's: frequent readings while driving or charging, then it stops
  reading an idle car so the car can fall asleep, and while it sleeps only checks (free) whether
  it's still asleep.
- Requests are counted per car per day in `api_usage`: billed readings in `data_requests`, free
  ones in `free_requests` (so Settings can say how many there were without pricing them), wakes in
  `wake_requests` and command messages in `command_requests`. `requestKind` in
  `web/src/core/fleet/client.ts` sorts them by path; a path it doesn't know counts as a billed
  reading, so the meter errs high, not low. A run writes a car's counts while it still holds the
  car's lease, so two runs never update the same row at once. Rows written before free requests
  were counted apart (2026-12-01) have every status check in `data_requests`, so November's and
  early December's cost reads high.
- A refused `vehicle_data` is still billed, so when Tesla refuses an account for a reason only the
  owner can fix (sign in again, wrong region, site not registered in the region), its cars are
  asked again hourly, not every minute, and Settings says what to do.

**Settings › Logging cost** shows the month's billed readings and free status checks, the billed
cost so far, what's left of it after the $10 credit (all of the person's cars together, since the
credit is per developer account), and, once there are 3 days of counts, the whole month at that
pace, before and after the credit. The pace runs from the first day anything was counted this
month, so cars linked mid-month aren't projected as if they'd been idle since the 1st. Months are
UTC, like `api_usage`'s days.

Rough monthly cost per car at the server's defaults (30 days):

| Activity | Cadence | Billed readings | Cost |
|---|---|---|---|
| Asleep or offline | status check every 15 min (free) | 0 (~2,900 free checks) | $0 |
| Driving 1 h a day | `vehicle_data` every 15 s | ~7,200 | ~$14.40 |
| Charging 2 h, 4 days a week | every 60 s | ~2,100 | ~$4.20 |
| Sentry keeping it awake at home, 12 h a day | every 15 min | ~1,400 | ~$2.90 |
| Winding down after 2 stops a day | every 2 min until idle 15 min | ~500 | ~$1.00 |
| **Total** | | **~11,200** | **~$22, before the credit** |

- **Driving is the bill**: an hour a day at 15 s is 240 readings a day, about two thirds of the
  total. Reading every 30 s instead would save about $7 a month per car, for coarser routes and
  speeds.
- **Sleeping is free.** A car that's asleep or offline, or online but left alone to fall asleep,
  only gets status checks. So `asleepInterval` (15 min) and `statusInterval` (5 min) don't cost
  anything; they only set how late a drive that starts from sleep is first seen.
- **Being kept awake costs.** A reason to stay awake (Sentry, Dog mode, preconditioning, an open
  door or trunk, an update downloading) means a reading every `blockedSleepInterval` (15 min: ~$5.80
  a month if it never stops); someone in the car means one every 2 minutes. An awake car with no
  reason is read every 2 minutes until it has been idle for 15, then left alone for 21 minutes
  with free status checks every 5; if it's still awake after that it gets one reading and is left
  alone again (about one reading every 25 minutes, ~$3.50 a month if it never sleeps).
- **The "drawing power" reason to stay awake is gone** (2026-12-01, see How drives are logged).
  It used to count, so after most drives the car was read every 15 minutes for as long as the
  cabin and battery drew a little power, which cost readings and kept it from sleeping.
- **Wakes** happen only when the owner presses Wake, at $0.02 each.

Two cars like this come to about $45 a month, about $35 after the shared $10 credit.

These are the server's defaults (`SERVER_DEFAULTS` in `web/api/_lib/poller.ts`), sparser than the
iOS logger's where readings are billed: the iOS defaults read a car kept awake every 2 minutes
(Sentry 12 hours a day would be about $22 a month on its own) and a driving car every 10 seconds.
Each person can override any interval in `user_settings.logger_settings`.

**Pure data logger (Fleet Telemetry).** Instead of polling, the car can stream what changes to a
server. Tesla bills streaming per signal sent (150,000 signals per $1), and its own estimate puts
two cars like these inside the $10 monthly credit. It needs FZERO's virtual key paired on each car,
car software 2024.26 or newer, and an always-on server that accepts the car's mutual-TLS
connection with its own domain and certificate (Vercel functions can't). Tesla's older Owner API
(the one apps used before Fleet API) isn't an option either: a registered Fleet API partner may not
use it (Fleet API Agreement § 5.6.28).

**Refresh now** (the Car screen's Refresh) reads one car straight away instead of at its next
scheduled reading, through the same lease and request counting as the poller. It never wakes the
car: an asleep car only gets a connection check, which is free. A car that's awake gets a full
reading, and since someone is looking, the logger then keeps reading it every 2 minutes for up to
15 (about seven readings, roughly $0.014) before letting it sleep again. At most one refresh per
car every 30 seconds.

**While the car drives or charges**, the run that holds its lease writes every reading to the
car's row as it comes (every 15 seconds while driving), not only when it lets go of the car, and
the site listens for changes to that row. The Car screen then shows the drive in progress: its
route so far on the map (updated in place, so a pan or zoom stays put; until then it follows the
car), distance and time, speed, power and heading.

**Wake** (on the Car screen while a car is asleep or offline) asks Tesla to wake the car, after a
confirmation that names the cost: a wake is billed at $0.02 and counted with the month's
requests, and Tesla allows three a minute per car. It then sets the car's next reading 30 seconds
out, under the car's lease so a run polling it can't put its old plan back, and the cron honours a
`next_poll_at` earlier than the logger's own plan (turning logging back on works the same way).
If the car isn't online yet when that run checks, the run looks again every 10 seconds until its
deadline rather than waiting out the 15-minute sleep interval. The site shows the car awake within
a minute or two. For the owner and their own cars, and only
while the car is being logged (a paused car wouldn't be read afterwards).

**Addresses**: the poller turns coordinates into a short street address ("12 Main St, Town") with
OpenStreetMap's Nominatim, which is free and needs no key. Its usage policy asks for an
identifying User-Agent, at most one request a second and no bulk use, so the poller looks up at
most a few points per run, one at a time: where the car is now (only when it has moved more than
150 m; at most every 2 minutes while it drives), where drives start and end, and where it
charges, filling in older ones a few at a time. Only coordinates are sent, rounded to about a
metre. Addresses are © OpenStreetMap contributors (ODbL), credited in Settings. A named place
(Home, Work) still wins over the address, and the site uses the current address only when it was
looked up within 200 m of the car's latest position (3 km while driving), since a failed lookup
leaves the previous one behind.

Known limit: a drive that starts while the car is asleep is picked up late, by up to the idle
check interval. Tesla's Fleet Telemetry (streaming, billed per signal; see Pure data logger above)
fixes that and costs less, but needs a long-running server of its own; the logger takes snapshots
from any source, so telemetry can feed it later without a rewrite.

**Live driving data, decided 2026-11-30**: Fleet Telemetry comes right after car controls, since it
needs the same two pieces (messages signed with TeslaLink's key, and that key on the car), plus an
always-on public server with its own domain and TLS certificate (not Vercel) and car software
2024.26 or newer. Until then the 15-second readings while driving stay as they are.

## How drives are logged

A parked car is read every 15 minutes at most, and less once it sleeps, so a drive is often first
seen already under way, and a short move can fall entirely between two readings. Decided
2026-12-01, after a day on which each of one car's trips came out as a guessed drive plus a real
one (one of them 980 minutes long), parking moves got the whole 16 minutes between readings as
their duration, and energy came out at 32 Wh/km. The rules live in `web/src/core/stateMachine.ts`,
`logger.ts` and `summarizers.ts`; `web/src/core/replay.test.ts` replays that day (coordinates
moved, addresses dropped) and checks them.

- **A drive first seen moving starts where the car was parked.** If the car was last seen parked
  recently enough, the drive is folded back to that spot and odometer. The car counts as parked
  at its last reading, or at any later status check that found it asleep or offline. Both cars
  report "offline", not "asleep", while they sleep at home, so offline counts too. A check
  during a drive doesn't count.
  - "Recently enough" means the longest the logger leaves a parked car unread, plus ten minutes.
    That's 36 minutes at the server's defaults.
  - The departure is estimated by covering the missed distance at 40 km/h, back from the first
    moving reading. It's never placed before the car was last known parked.
  - The drive's first position is that parked reading, moved to the estimated time
    (`source = 'inferred'`), and the drive is marked `start_estimated`. That position counts for
    the start's time, place and odometer, but never for speed, power or temperatures.
  - The car's state reads "driving" from the estimated time too, like the drive, but never from
    before the state it leaves began (a status check can find a car that was being left to sleep
    online after the parked reading the drive folds back to).
  - The parked reading's battery and range count as the start's when it's under an hour old and
    nothing was charged since. Otherwise they're extrapolated from the rate the seen part of the
    drive used them. That needs at least a kilometre seen and a believable rate; without it, the
    drive has no energy figure.
  - This applies to a gap of any length (a 3-minute gap used to lose the start of a drive).
  - A charge in the gap is still logged, at the parked spot, ending before the drive left.
- **A move seen only as two parked readings in different places** (100 m or more on the
  odometer; it used to take 200 m) is an inferred drive. Its start and end mark the window it
  happened in: from when the car was last known parked to the reading that found it moved.
  - It has no duration, average speed or energy, and doesn't count towards driving time.
  - When the gap is longer than the folding window (say the poller was down), a drive found
    moving gets the gap as an inferred drive and starts at its own first reading.
- **Where a drive ends.** Normally at the parked reading that follows it.
  - If that reading came more than 5 minutes after the last moving one, the drive ends once the
    remaining distance is covered at 40 km/h.
  - A car found asleep mid-drive ended the drive where it was last seen.
  - The parked reading is stored once, as the drive's last position, not again as a parked one.
- **Moving** means in D, R or N, or no gear reported but a speed above zero. A speed Tesla leaves
  out is unknown, not zero; only Park means standing still.
- **Power drawn after a drive no longer keeps the car awake.** It's the cabin and battery winding
  down. Counting it as a reason to stay awake kept the car awake and read every 15 minutes.
- **Elevation**: the Fleet API doesn't report it, so ascent and descent are empty, not 0.

**Energy used** is rated range lost × the car's consumption per rated km. That's the car's own
accounting of the battery, so it includes the cabin and everything else the drive used.
Integrating the power readings (as the logger did before) misses most accelerations and regen at
one reading every 15 seconds.
- The start is the first reading's range, or the estimate above. The end is the lowest of the
  last three readings, since the range bounces up a little right after stopping.
- Under a kilometre there's no figure, and no efficiency is shown either.
- Period totals take efficiency only from drives that have an energy figure, and report how many
  kilometres that covers. Driving time counts followed drives only; distance counts all drives.

**Consumption per rated km** is learned from AC charges: energy added over range added.
- Each charge is read from its first reading to its last one at or below 95% (above that the car
  balances the pack), and only charges that gained at least 10 points count. A charge without
  readings is judged by its totals, as before. DC fast charges are left out.
- The most common value wins, needing more agreement at finer precision. The logger reads the
  last 40 AC charges.
- The charge-energy counter is summed across resets, so a session that restarts its count isn't
  undercounted.
- When the learned figure changes, every closed, followed drive of that car is restated with it.
  A drive first seen moving is summarized again from its readings, since only its first
  (inferred) position says how its start was known: one whose start couldn't be worked out keeps
  no energy, and one whose start was worked out stays an estimate.

**Until a car has learned its own figure**, a typical one for its model and trim stands in, and
its drives are marked `energy_estimated`. So far only the Model 3 rear-wheel drive (trim "50") has
one: 0.131 kWh per rated km. That's about 57 kWh usable over the EPA's 272 mi (437.7 km), and a
steady-speed stretch of a logged drive gave 0.133.
- Other cars, the Model Y Performance among them, show no drive energy until they've learned their
  own figure from charges.
- The trim comes from the latest reading, since the stored vehicle config doesn't keep it.
- The default is never saved as the car's own figure.

**Deploying**: the two new columns (`drives.start_estimated` and `drives.energy_estimated`, both
false by default, so older clients and old rows are unaffected) come from
`20261201120000_drive_tracking.sql`. It must be applied before this code deploys, because the
poller writes both with every drive. Drives logged before keep their old figures (durations of
inferred drives, power-integrated energy) until something restates them. The site doesn't show
that old energy: until a car has learned its own figure, a followed drive whose energy isn't
marked as an estimate can only be a power-integrated one, so the screens leave it out of the
drive, the totals and the yardstick (`withShownEnergy` in `web/src/data/drives.ts`).

## Running it

```bash
cd web
npm install
npm run dev        # the site on http://localhost:5317
npm test           # core tests (ported from the Swift core), the photo picker, sign-in links, Tesla registration
npm run typecheck
```

`npm run dev` serves the site only. Signing in works locally when `web/.env.local` has the public
Supabase settings (`VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`; both are on Vercel too), but the
server functions (Settings' accounts and setup, the poller) need `vercel dev`, which runs them
with the project's Development settings.

TeslaLink keeps to itself so it doesn't collide with the owner's other projects: its own dev
ports (5317, and 5318 for `npm run preview`; Vite's default 5173 belongs to other projects), its
own `teslalink.*` browser storage keys, and its own Supabase project.

## Signing in

People sign in with an email and password (Supabase Auth; since 2026-12-01, before that by email
link). "Forgot password, or never set one?" emails a link that opens the site signed in and asks
for a new password before anything else; it's also how an account made with the old email-link
sign-in gets its first password. Settings › Signed in can change the password. Passwords are at
least 10 characters. New sign-ups are off (`enable_signup = false` in `web/supabase/config.toml`),
so accounts are made in Supabase, not from the site. A link that has expired or was already used
comes back with an error, which the sign-in form explains.

- Supabase's built-in email (the password links) sends only to members of the Supabase project's
  team, and only a few emails an hour. For one owner that's enough; anyone else needs custom SMTP
  (Supabase › Authentication › Emails).
- The server checks who's signed in with the publishable key, so even before the service key is
  set, Settings can say what the server is missing.
- Linking Tesla accounts and the server setup are for the emails in `OWNER_EMAILS` only: every
  linked car is polled on the owner's Tesla developer account, which bills per request.

## Car images

The Car screen shows, best first:

1. **Tesla's configurator render** of the car in its own paint (the "builder image", as in the
   iOS app), for every Model 3 and Model Y once the car has reported its colour. Paint and wheels
   come only from what the car reports (`vehicle_config.exterior_color`, `wheel_type`), never from
   the vehicle list's option codes, which for a Model 3 or Y are often the same placeholder for
   every car (Solid Black, 19-inch wheels). The browser loads
   it straight from Tesla (`static-assets.tesla.com/configurator/compositor`, front three-quarter
   view, 720 × 405, transparent, 130–370 KB) without a referrer, and the stage crops it to where
   the car sits. Checked 2026-11-30 against the requests tesla.com's design studio makes:
   - The older designs (Model 3 2017–2023, Model Y 2020–2024) take the paint and wheel codes,
     view `STUD_3QTR`, and render in the car's own wheels. A wheel the configurator doesn't know
     is drawn as no wheel, so unrecognised wheels get the base wheel.
   - The current designs need a trim and an interior code as well (`$MT367` … `$IBB8`, view
     `STUD_FRONT34` for the Model 3; `$MTY97` … `$IBB6`, view `FRONT34` for the Model Y). The site
     uses the standard trim's body and the standard 18-inch wheels (`W38C`, `WY18P`); the other
     wheels' codes aren't known yet, so a car on 19- or 20-inch wheels shows the 18s. Without the
     interior code, or with only the older codes, the configurator refuses (412) or draws the old
     body.
   - The Model S comes out as the 2012 car and the Model X without wheels, and there's no
     Cybertruck, so those keep their photo.
   Using Tesla's renders was the owner's call on 2026-11-30: the Fleet API Agreement grants no
   licence to Tesla's images (§§ 7, 14.3), see Setting up below.
2. **A photo of the model and generation**: Model S, Model 3 (2017–2023 and 2024 on), Model X,
   Model Y (2020–2024 and 2025 on) and Cybertruck, openly licensed from Wikimedia Commons (six
   CC0, the Model X CC BY-SA 4.0). They were cut out locally with macOS Vision, turned to face
   left and saved as 1000 px WebP in `web/public/vehicles/`, 45–80 KB each. They show the model,
   not the car's own paint.
3. **The drawn steel render** from the design, for anything else and whenever an image fails to
   load.

- `web/src/ui/vehiclePhotos.ts` picks the image and is the record of each photo's source,
  author, licence and changes. Settings › Car images shows it, which is the attribution the
  Model X's licence asks for. `web/public/vehicles/CREDITS.md` repeats it, and a test fails if the
  two disagree or a file's size doesn't match.
- The model comes from `vehicle_config.car_type`, or the VIN's 4th character. The generation
  comes from the wheel name when it's recognised, otherwise the model year (VIN position 10).
  The newer wheel names (Photon, Nova, Crossflow, Helix) haven't been seen in a real API response
  yet.

## Setting up the live site (owner)

**The site moved to https://fzero.app on 2026-12-01** (the owner's domain, registered at Dynadot
with A records pointing at Vercel; `www.fzero.app` redirects to it, and `teslalink.vercel.app`
still serves the same site). `PUBLIC_ORIGIN` is `https://fzero.app`, Supabase's Site URL is
`https://fzero.app` with `https://fzero.app/**`, the old address, `http://localhost:5317/**` and the
iOS app's `teslalink://auth/callback` as redirect URLs, and the Tesla developer app lists
`https://fzero.app` as an allowed origin and `https://fzero.app/api/tesla/callback` as a redirect
URI. After the move the owner registers fzero.app with Tesla (Settings › Server setup) and pairs
TeslaLink's key with `https://tesla.com/_ak/fzero.app`. The history below names the old address.

Done already: TeslaLink's own Supabase project, `teslalink` (ref `zqksvtegntkwmylqzsud`,
us-east-2, `https://zqksvtegntkwmylqzsud.supabase.co`, $10 a month) with both migrations applied,
and its own Vercel project, `teslalink`, at https://teslalink.vercel.app with the public settings
`VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` (every environment) and `PUBLIC_ORIGIN`
(Production). Vercel isn't connected to the GitHub repository, so deploys run from this folder
(`cd web && vercel deploy --prod`); connecting it (`vercel git connect`, root directory `web`)
would deploy every push. The Tesla key pair exists too: `private-key.pem` at the repository root
(git-ignored; back it up, since vehicle commands or Fleet Telemetry would need it, and losing it
means a new pair and registering again) and the public key in
`web/public/.well-known/appspecific/`, which the site serves for Tesla. Supabase's sign-in
addresses are set too (2026-11-30, from `web/supabase/config.toml` with `supabase config push`):
the Site URL `https://teslalink.vercel.app` and the redirect URLs
`https://teslalink.vercel.app/**` and `http://localhost:5317/**`. Before that, email links went to
Supabase's default Site URL, `http://localhost:3000`.

1. **Sign in** with the email that's on the Supabase project's team (the built-in email only
   sends there). After that, you can turn off "Allow new users to sign up" (Supabase ›
   Authentication › Sign In / Providers).
2. **Server settings** in Vercel (the project's Settings › Environment Variables, Production),
   entered by the owner:
   - `SUPABASE_SERVICE_ROLE_KEY`: Supabase › Project settings › API keys (the `service_role` key,
     or a secret key).
   - `OWNER_EMAILS`: your sign-in email (several, comma-separated).
   - `TOKEN_ENCRYPTION_KEY` and `CRON_SECRET`: random values. From `web/`, these put them straight
     into Vercel without showing them:
     `openssl rand -base64 32 | tr -d '\n' | vercel env add TOKEN_ENCRYPTION_KEY production --sensitive`
     and `openssl rand -hex 32 | tr -d '\n' | vercel env add CRON_SECRET production --sensitive`.
   - `TESLA_CLIENT_ID`, `TESLA_CLIENT_SECRET`: from step 3.
3. **Tesla developer app** (developer.tesla.com). First, the name: the Fleet API Agreement
   (§ 7, version of March 21, 2025) doesn't allow "Tesla", a Tesla trademark or a Tesla model
   name in an application's name, so register it under another name. The same agreement grants
   no use of Tesla's branding or images outside plain-text compatibility statements (§§ 7, 14.3,
   14.4); the owner chose to show Tesla's configurator renders anyway (2026-11-30), as the iOS
   app does. Allowed origin `https://teslalink.vercel.app`, redirect URI
   `https://teslalink.vercel.app/api/tesla/callback`, scopes Vehicle Information and Vehicle
   Location. The registered domain must match the allowed origin, and Tesla ties registration to
   it: moving to another domain later means registering again.
4. **Redeploy** the latest Production deployment (Vercel › Deployments › its menu › Redeploy):
   settings take effect from the next deployment. Vercel isn't connected to GitHub, so this
   rebuilds what was last deployed from this folder. Then sign in and open Settings.
   Server setup lists anything still missing or wrong. Then **Register with Tesla** for your
   region (once per region; it uses the client secret on the server, so nothing secret is typed
   anywhere), and **Connect Tesla account**.
5. **First real test.** After connecting, the account's cars appear in Settings and on the Car
   screen. Within a few minutes the car's state and battery fill in, the Vercel runtime logs show
   `/api/cron/poll` polling it, and Settings › Logging cost starts counting requests.

## Car controls

The Car screen has a **Controls** panel for the site's owner (one tap sends a command): lock and unlock, Sentry, flash the
lights, honk, climate on and off with a cabin temperature, vent and close the windows, start and
stop charging, the charge limit, the charge port, the frunk and the rear trunk. Remote start isn't
there and won't be. Most cars today accept only commands signed with the app's private key, sent
through `POST /api/1/vehicles/{vin}/signed_command`; that's what this does.

What the owner does first (the site helps with each):
1. In developer.tesla.com › the app › API & Scopes, add **Vehicle Commands** and **Vehicle
   Charging Management**.
2. Put the private key the site's public key belongs to into Vercel, from the Mac:
   `cd ~/TeslaLink/web && vercel env add TESLA_PRIVATE_KEY production --sensitive < ../private-key.pem`.
   It must be this key: its public half is the one registered with Tesla.
3. Settings › Tesla accounts › **Grant control access**: signs in to Tesla again, asking for the
   command scopes. "Car controls: access granted" shows when it worked.
4. Add TeslaLink's key to each car: open `https://tesla.com/_ak/fzero.app` on the phone
   and approve it in the Tesla app. **Check keys** shows which cars have it, and the panel's
   **Check connection** asks the car itself (a handshake; nothing changes on the car).

How it works:
- **Protocol.** Tesla's nine `.proto` files and Apache-2.0 licence are vendored unmodified in
  `web/proto/vehicle-command/` (pinned commit, see `SOURCE.md`); `npm run proto:gen` (needs
  `protoc` locally, never run by the build) generates `web/api/_lib/vcp/gen/`. The session
  handshake, signing (HMAC, or AES-GCM "detached" where the car supports it), response decryption,
  faults and retries are ported from Tesla's Go `vehicle-command` repository into
  `web/api/_lib/vcp/`, each file saying what it ports. Server-side only; the site never sees a key.
- **Sessions.** One per car and domain (the security controller for locks and closures, the
  infotainment computer for the rest) in `vehicle_command_sessions`, service role only, holding no
  secret: the shared key is derived again for each command. The anti-replay counter is written
  before each message goes out, under a per-car command lock (separate from the poller's lease, so
  a car being logged mid-drive still takes commands; it expires on its own).
- **Safety.** Owner only (OWNER_EMAILS must be set), own cars only. Buttons send straight away
  (no confirmation dialog, the owner's choice on 2026-12-01); for unlocking, opening the frunk or
  trunk, turning Sentry off and venting the windows the request must still carry `confirmed: true`,
  which the site sends, so no other caller sends those by accident. A sleeping car is never woken by a command: the panel says so and
  Wake (which asks about its cost) is there. A message is retried (at most three times, each a new
  message) only when the car turned it away before acting on it (busy, or out of step with its
  session) or the connection never opened; after a server error, a timeout (Tesla's server or a part
  of the car not answering in time) or an unreadable reply the result is "may have run" and nothing
  is resent, since sending a trunk, honk or flash twice can undo it. For those toggling commands
  even the car's "internal error" ends as "may have run". If the site itself gets no answer, it
  says the same. A car linked by two people on the site takes no commands (their counters would
  collide).
- **Record and cost.** Every command is recorded in `vehicle_commands` (the owner can read their
  own), refused ones included, with what happened and how many requests it took (a record the
  server never finished shows as "may have run" after 90 seconds); requests are counted in
  `api_usage.command_requests` at Tesla's $0.001 each (1,000 commands per $1) and included in
  Settings' monthly cost. Tesla allows 30 commands a minute per car; the server stops at 24 requests.
- **Tests.** The crypto is checked against the test vectors in Tesla's repository and protocol
  document; the HMAC, detached and response vectors not published by Tesla were derived from its Go
  construction by the research scripts, so they prove agreement with that construction, not with a
  car. A simulated car (`web/api/_lib/vcp/testing/fakeCar.ts`, built from Tesla's reference
  verifier rules) exercises handshakes, faults, retries and replies end to end. **Nothing has been
  sent to a real car yet**: the first real messages are the owner's, starting with Check connection
  and then Flash lights.

## Status (2026-11-30)

Done:
- **Core port**: the whole Swift core in `web/src/core/` (models, state machine, logger with
  JSON checkpoints, summarizers, analytics, Fleet API client and auth, account linking). Tests
  ported from the Swift suite plus web-only ones (a refresh saves the new token before anyone
  uses it; error statuses map to typed codes; the machine survives a JSON round trip).
  Deliberate differences from the Swift: parked drain calls a stop's sleep share unknown when no
  state record covers it; the logger reports expired tokens and wrong regions to its caller
  instead of retrying forever; tariff prices take an explicit time zone.
- **Site**: Car, Drives and drive detail (route map coloured by speed, speed / power /
  elevation charts), Charging, charge detail and live charging (power curve, battery with the
  limit line, off-peak bands), Insights (distance, efficiency vs temperature, battery health,
  parked drain), Settings (units, Night / Daylight / system theme, server setup, Tesla accounts
  with Check for cars, places with prices and an off-peak window, JSON export). Wide screens
  follow the iPad artboard, phones the iPhone ones.
- **Sign-in**: the first screen is the email sign-in; expired or used links are explained.
  Checked in a browser on the local dev server: the sign-in screen at phone and desktop widths,
  an expired link, and Settings' new panels with sample answers.
- **Server code**: schema with RLS, Postgres store, Tesla sign-in (connect / callback with the
  region and same-user checks), accounts, Check for cars, disconnect, per-car pause, settings,
  setup status, registering with Tesla, and the cron poller with leases, the refresh lock,
  per-car request counting and hourly back-off on account problems. A missing setting comes back
  as a message that names it. `npm run build` passes.
- **Supabase**: TeslaLink's own project with the schema and the foreign-key indexes the
  performance advisor asked for.
- **Car images**: Tesla's configurator render in the car's own paint for every Model 3 and
  Model Y (and its own wheels on the older designs), photos for the other models and for a car
  that hasn't reported its paint yet, credited in Settings (see Car images above). Every render
  URL the site builds for the sample cars loads; checked in a browser at desktop and phone widths
  with sample cars, not yet with a real car's data.
- **Sign-in addresses** in Supabase (2026-11-30): an expired or invalid link now comes back to
  the site, which explains it, instead of to `localhost`.
- **Preview deploy** checked 2026-11-30: pages load, the public key is served at
  `/.well-known/appspecific/com.tesla.3p.public-key.pem`, and the functions refuse requests
  without a sign-in or the cron secret. Supabase accepts the publishable key the server checks
  sign-ins with.

- **Live**: signed in, registered with Tesla in North America, one account linked with two cars
  (a 2022 Model Y and a 2024 Model 3); the poller read both within a minute of linking
  (2026-11-30), with their requests counted.
- **Car screen around live data**: how fresh the reading is and when the next one comes (ticking),
  Refresh now, a "Right now" panel with everything the latest reading says (driving or charging
  figures when that's what the car is doing, battery, cabin, tires, odometer, software and why
  it's awake), and no empty week tiles for a car that's just been linked. On request, from Tesla:
  nearby Superchargers with their free stalls, and the software's release notes. Checked in a
  browser with the two cars' real latest readings at desktop and phone widths.
- **Sign-in screen ("After Hours", 2026-11-30)**: no car image; a graphite showroom in layered
  blacks and grays, one strip of light along the floor line (the logo's light bar), the sign-in
  card under a soft ceiling light. From the libraries.dev components: a mono `border-beam`
  `pulse-outside` glow on the empty email field for about five seconds after the entrance, and
  `metal-fx` liquid metal on "logged." in Night (metal-fx loads on demand, only with WebGL2, the
  app and the OS both dark, and motion allowed; it rests after one short run). Every animation
  plays once; Reduce Motion shows the final state at once, and forced colours drop the decoration.
  `metal-fx` is pinned to 2.0.11 because the word swap relies on how that version reveals itself.
- **Getting ready for controls**: Settings shows whether each account granted control access,
  Grant control access asks for the command scopes, and Check keys asks Tesla which cars have
  TeslaLink's key.
- **Drives that never finished (fixed 2026-11-30)**: saving a drive or charge sent its id, which
  Postgres refuses for identity columns, so a drive's running totals and its finish never saved
  and it stayed "in progress" with no figures. The converters no longer send the id, and opening
  a car's logger now closes every drive or charge it left open after the car stopped (each at its
  last reported position), so stuck drives close themselves on the next reading. The Car screen
  shows an open drive only while the car is driving.
- **Live while driving, Wake, addresses and Lucide icons**: see the poller section above. The
  `vehicles.latest_place` column (`20261130200000_vehicle_place.sql`) went onto the live database
  before this code deployed; any later migration the code reads must likewise go first, since
  Supabase refuses a whole read that names a missing column. Icons
  come from Lucide (`lucide-react`, ISC, pinned), drawn with square caps and mitred joins.
- **Drive tracking (2026-12-01)**: drives first seen moving fold back to where the car was parked,
  parking moves are windows without a duration, drives end when the car arrived, energy comes from
  rated range lost, and consumption is learned from charges' readings, with a Model 3 RWD default
  until then. See How drives are logged. The core and its tests are done, including a replay of a
  real day.

Not done or not verified:
- **Drive tracking** isn't deployed: `20261201120000_drive_tracking.sql` isn't applied yet, and
  must go first. The shared row converters in `web/src/data/rows.ts` map `start_estimated` and
  `energy_estimated` both ways, for the site and the server's store alike.
  - Drives logged before it keep their old figures until the car learns its own consumption. The
    screens (site and iOS app) hide their power-integrated energy meanwhile, but the rows still
    hold it. A one-time repair of the affected car's rows to what the replay logs (folded starts,
    the model's typical figure marked as an estimate, parking moves without a duration) is
    written and waits on the owner.
  - In the replay the morning trip comes to 110 Wh/km and the first trip to ~124. Its parked
    reading is 16 minutes old with nothing charged, so it counts as fresh and is used as measured:
    it was taken about 6 minutes before the estimated departure, and the ~156 Wh/km of the
    unseen first 6.6 km (a cabin at 30 °C being cooled) is real consumption, not drift. The
    107–110 first aimed for came from the followed part alone. Kept as is.
- **Refresh now, Wake, the extras and Check keys** haven't run against Tesla yet. Tesla doesn't
  document the nearby-chargers, release-notes or fleet-status answers field by field, so their
  parsers take what's there and well-typed (`web/src/core/fleet/extras.ts`). Its docs don't name
  the scope `wake_up` needs either; if it refuses, Grant control access asks for every scope.
- **Car controls**: built and tested against Tesla's vectors and a simulated car, not yet against
  a real car (see Car controls above).
- Tesla doesn't document what the registration check returns for an unregistered domain; the
  site takes a 404 to mean "not registered".
- Vercel's function build logs harmless TypeScript notes (it can't find the `node` and
  `vite/client` type packages while checking `api/`); the functions build and run anyway.
- A real Tesla account and car: decoding is tested against the hand-written sample only.
- China: registering needs a separate developer app at developer.tesla.cn, so Server setup
  offers North America and Europe only.
- **Free request counting** isn't deployed: `20261201130000_free_requests.sql` (adds
  `api_usage.free_requests`) should be applied before the code that writes it. If the code goes
  first, the poller keeps the billed counts and drops the free ones until the column exists.
- Pausing logging per car works from Settings › Tesla accounts, but changing the polling
  intervals still means editing `user_settings.logger_settings` by hand; there's no screen yet.
- The iOS app still logs on its own; moving it onto this server comes after the web.
