# TeslaLink

A Tesla data logger in the spirit of TeslaMate: drives, charging, battery health and parked
drain, without Docker or Grafana.

**Direction (2026-11-29): web first, with a server, then iOS.** A small server (Vercel
functions + Supabase Postgres) reads the car around the clock and keeps the history; the
website in [`web/`](web/) shows it, and the iOS app will later read the same data instead of
logging on its own. See [docs/WEB.md](docs/WEB.md). This replaces the original brief
("everything on iOS, no server"). The iOS app below still works on its own (on-device logger
and SQLite) until it's moved onto the server.

The rest of this README describes the iOS app as it is today.

- **Car tab:** your car in its real paint and wheels, or a drawn live view showing open
  doors, trunks, charge port, tire pressures, lock and Sentry. Also battery ring, climate,
  live charging details and location.
- **Drives:** automatic logging. Routes come from phone GPS, colored by speed, power or
  elevation, with speed, power and elevation charts and per-drive efficiency.
- **Charging:** sessions with energy added, wall energy, charging efficiency, charge curve,
  and cost per place with off-peak pricing.
- **Insights:** distance, efficiency vs. temperature, battery health (range at 100%,
  usable kWh), parked drain, cost per km/mi, fast-charging share.
- Multiple cars, metric/imperial units, notifications, JSON export. Read-only: it never
  sends commands to your car.

## Design

Stainless steel, cut corners and a single strip of light. Tokens and components are in `App/Design/`; see [design/README.md](design/README.md) for the full design system.

## Project layout

```
App/                      SwiftUI app (iOS 18+, iPhone & iPad)
  Design/                 Brand tokens, components, appearance
  Services/               AppModel, phone GPS tracker, Keychain, settings
  Views/                  Dashboard, Drives, Charging, Insights, Settings
Packages/TeslaLinkCore/   Swift package with all logic, testable without Xcode
  API/                    Fleet API client, OAuth (PKCE), vehicle image URLs
  Engine/                 State machine, logger actor, summarizers
  Analytics/              Efficiency, degradation, parked drain, geo math
  Storage/                SQLite log store
docs/                     Architecture and Fleet API setup
scripts/                  One-time Tesla partner registration
```

## Getting started

Working on a Mac? Start with [docs/LOCAL_DEV.md](docs/LOCAL_DEV.md).


1. Set up a Tesla developer app: the app walks you through it, or see
   [docs/FLEET_API_SETUP.md](docs/FLEET_API_SETUP.md).
2. Optional: `cp Config/Secrets.example.xcconfig Config/Secrets.xcconfig` and fill it in, to
   build the developer app in. Otherwise the app's setup (or a setup link) adds it.
3. `brew install xcodegen && xcodegen && open TeslaLink.xcodeproj`
4. Run on your phone. Tap **Connect Tesla account** (link as many accounts as you like),
   and allow location **Always** so drives are logged automatically.

No Tesla developer account yet? Tap **Explore with a demo car** on the first screen: a
simulated Model Y with a month of generated drives and charges and a charge in progress. Demo
data lives in its own database file, rebuilt at each launch, and never mixes with your real log.

Core tests (Linux or macOS): `cd Packages/TeslaLinkCore && swift test`

CI builds the iOS app with Xcode on every push (`.github/workflows/ios-build.yml`) and runs the
core tests on Linux and macOS.

## How it works on iOS

iOS doesn't let apps run in the background all the time, so TeslaLink works around that:

- When you start moving, the app is relaunched and kept running for the whole drive.
- Background refresh catches charging sessions.
- Activity it missed (say, someone else drove the car) is reconstructed from the readings
  before and after.

Details are in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Relationship to TeslaMate

TeslaLink is inspired by [TeslaMate](https://github.com/teslamate-org/teslamate) and
re-implements its logging approach from scratch in Swift. It contains no TeslaMate code
and is not affiliated with TeslaMate or Tesla, Inc. TeslaMate is AGPL-3.0. Copying its
source into this project would make the app AGPL as well.
