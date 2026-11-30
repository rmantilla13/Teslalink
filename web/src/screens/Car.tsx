// Car: the car and its battery, everything it reported in its latest reading, recent drives and
// the week in numbers (Main and iPad artboards). The header says how fresh the reading is and when
// the next one comes, and Refresh reads the car now (never waking it).

import { useState, type ReactNode } from "react";
import { Link } from "react-router";
import { anyDoorOpen, anyTrunkOpen, chargeIsOpen, driveIsOpen, vehicleModelName, type Drive, type VehicleSnapshot } from "../core/models";
import { api, type ChargingSiteSummary, type ReleaseNoteSummary } from "../data/api";
import { batteryHealthPercent, weekStats } from "../data/analytics";
import { usePrefs } from "../data/prefs";
import { distanceMeters } from "../core/geo";
import { useLoad, useSource, type CarStatus } from "../data/source";
import { BatteryBar, Button, ButtonLink, Empty, Notice, PageHead, Panel, Readout, StatTile, StateChip, type Tone } from "../ui/components";
import { VehicleVisual } from "../ui/CarRender";
import { compass, DASH, dayLabel, duration, Fmt, inAbout, time, updatedAgo } from "../ui/format";
import { fenceMap, placeName } from "../ui/places";
import { RouteMap } from "../ui/RouteMap";
import { useSelectedVin } from "../ui/Shell";
import { useNow } from "../ui/useNow";
import { SessionCharts } from "./ChargeDetail";
import { DriveRow, typicalEfficiency } from "./Drives";

const DAY = 86_400_000;

export function Car() {
  const { vin, loading } = useSelectedVin();
  const f = new Fmt(usePrefs().units);
  const { data } = useLoad(async (s) => {
    if (!vin) return null;
    const [vehicle, status, drives, charges, fences] = await Promise.all([
      s.vehicles().then((v) => v.find((x) => x.vin === vin)!),
      s.status(vin),
      s.drives(vin, { from: Date.now() - 60 * DAY }),
      s.charges(vin),
      s.geofences(),
    ]);
    // Open rows count only in their own state: one at any other time is one the server hasn't
    // closed yet, not what the car is doing.
    const live = status.state === "charging" ? charges.find(chargeIsOpen) ?? null : null;
    const drive = status.state === "driving" ? drives.find(driveIsOpen) ?? null : null;
    // The drive in progress: its route so far, for the map while the car is on the road.
    const [samples, route] = await Promise.all([
      live?.id != null ? s.samples(live.id) : [],
      drive?.id != null ? s.positions(drive.id) : [],
    ]);
    return { vehicle, status, drives, charges, live, drive, route, samples, fences: fenceMap(fences) };
  }, [vin]);

  if (!vin && !loading) {
    return (
      <div className="page">
        <PageHead title="Your car" />
        <Panel>
          <Empty glyph="online" title="No cars yet">Cars appear here once a Tesla account is connected in Settings.</Empty>
          <div style={{ display: "grid", placeItems: "center" }}><ButtonLink to="/settings">Open Settings</ButtonLink></div>
        </Panel>
      </div>
    );
  }
  if (!data) return <div className="page" />;

  const { vehicle, status, live } = data;
  const snap = status.snapshot;
  // The latest report first: the vehicles row only has what was known at linking (model and
  // option codes), while each snapshot carries the wheels, paint and trim.
  const config = snap?.config ?? vehicle.config;
  const charging = status.state === "charging";
  const driving = status.state === "driving";
  const place = driving ? nearPlace(snap, status.place) : whereParked(snap, data.fences, data.drives, status.place);
  const now = Date.now();
  const weekFrom = now - 7 * DAY;
  const week = weekStats(data.drives, data.charges, weekFrom);
  const hasWeek = data.drives.some((d) => d.startDate >= weekFrom) || data.charges.some((c) => c.startDate >= weekFrom);
  const health = batteryHealthPercent(data.charges, vehicle.efficiencyKwhPerKm ?? null);
  const recent = [...data.drives].sort((a, b) => b.startDate - a.startDate).slice(0, 4);
  const typical = typicalEfficiency(data.drives);
  const open = snap ? openParts(snap) : null;

  return (
    <div className="page">
      <PageHead
        label={[config ? vehicleModelName[config.model] : null, config?.trimBadging?.toUpperCase(), place].filter(Boolean).join(" · ") || undefined}
        title={vehicle.displayName}
        aside={<>
          <Freshness status={status} />
          {status.logging !== false && (status.state === "asleep" || status.state === "offline") && <WakeButton vin={vehicle.vin} name={vehicle.displayName} />}
          <RefreshButton vin={vehicle.vin} />
          <StateChip state={status.state} detail={chipDetail(status, f)} />
        </>}
      />
      {status.pollError && <Notice tone="amber">The last reading didn't work: {status.pollError}</Notice>}

      <div className="grid-2 grid-2--stretch">
        <Panel hero>
          <VehicleVisual vin={vehicle.vin} config={config} name={vehicle.displayName} charging={charging} portOpen={snap?.chargePortDoorOpen ?? false} />
          {snap?.batteryLevel != null ? (
            <BatteryBar level={snap.batteryLevel} limit={snap.chargeLimitSoc} charging={charging}
              aside={charging && snap.minutesToFullCharge != null
                ? <span className="caption">{snap.chargeLimitSoc ?? 100}% in <span className="num" style={{ color: "var(--ink)" }}>{duration(snap.minutesToFullCharge)}</span></span>
                : <Readout label="Range" value={f.distanceValue(snap.ratedRangeKm, 0)} unit={f.distanceUnit} />} />
          ) : (
            <span className="caption">Battery level appears after the car next reports.</span>
          )}
          <div className="readouts readouts--ruled">
            <Readout label={open ? "Open" : "Locks"} value={open ?? (snap?.locked == null ? DASH : snap.locked ? "Locked" : "Unlocked")}
              tone={open || snap?.locked === false ? "taillight" : undefined} />
            <Readout label="Sentry" value={snap?.sentryMode == null ? DASH : snap.sentryMode ? "On" : "Off"} tone={snap?.sentryMode ? "amber" : undefined} />
            <Readout label="Inside" value={f.degrees(snap?.insideTempC)} />
            <Readout label="Outside" value={f.degrees(snap?.outsideTempC)} />
          </div>
        </Panel>

        {live ? (
          <Panel title={`Charging now · ${placeName(live.geofenceID, live.address, data.fences)}`} aside={<Link to="/charging/live">Details</Link>}>
            <div className="readouts" style={{ ["--cols" as string]: 3 }}>
              <Readout label="Added" value={`+${f.energyValue(live.energyAddedKwh)}`} unit="kWh" tone="charge" />
              <Readout label="Power" value={snap?.chargerPowerKw != null ? Math.round(snap.chargerPowerKw) : DASH} unit="kW" />
              <Readout label="Cost so far" value={f.money(live.cost)} />
            </div>
            <SessionChartsInline samples={data.samples} />
          </Panel>
        ) : snap?.latitude != null && snap.longitude != null ? (
          <Panel flush title={driving ? `On the road${place ? ` · near ${place}` : ""}` : `Parked${place ? ` · ${place}` : ""}`}
            aside={data.drive?.id != null ? <Link to={`/drives/${data.drive.id}`}>This drive</Link> : undefined}>
            {/* A new car or a new drive gets a fresh map that follows it, even after a pan or zoom. */}
            <RouteMap key={`${vehicle.vin}:${data.drive?.id ?? "parked"}`} positions={data.route.length > 1 ? data.route : undefined}
              markers={[{ lat: snap.latitude, lon: snap.longitude, kind: "car" }]} label={`${vehicle.displayName}'s location`} />
          </Panel>
        ) : (
          <Panel title="Location"><Empty glyph="pin" title="Location not known yet">It appears after the car next reports its position.</Empty></Panel>
        )}
      </div>

      {snap && <RightNow snap={snap} status={status} drive={data.drive} f={f} />}
      {snap && <FromTesla vin={vehicle.vin} awake={status.state !== "asleep" && status.state !== "offline"} f={f} />}

      {recent.length > 0 || hasWeek ? (
        <div className="grid-2">
          <Panel flush title="Recent drives" aside={<Link to="/drives">See all</Link>}>
            {recent.length ? (
              <div className="rows">{recent.map((d) => <DriveRow key={d.id} drive={d} fences={data.fences} f={f} typical={typical} />)}</div>
            ) : (
              <Empty glyph="driving" title="No drives this week">They'll appear here after the next drive.</Empty>
            )}
          </Panel>
          <div className="tiles">
            <StatTile label="This week" value={f.distanceValue(week.distanceKm, 0)} unit={f.distanceUnit} />
            <StatTile label="Efficiency" value={f.efficiencyValue(week.efficiencyWhPerKm)} unit={f.efficiencyUnit} tone="charge" />
            <StatTile label="Charged" value={f.energyValue(week.energyAddedKwh)} unit="kWh" />
            <StatTile label="Battery health" value={health != null ? health.toFixed(1) : DASH} unit={health != null ? "%" : undefined}
              note={health == null ? "Needs a few charges" : undefined} />
          </div>
        </div>
      ) : (
        <span className="caption">
          {status.since ? `Logging since ${dayLabel(status.since, now, true).toLowerCase()}. ` : ""}Drives, charging sessions and the week's totals appear here as they happen.
        </span>
      )}
      {driving && data.drives.some(driveIsOpen) && <span className="caption">A drive is in progress; its totals update as the car reports.</span>}
    </div>
  );
}

/** "Updated 3 min ago · next reading in 12 min", counting on its own so the rest of the screen
 *  doesn't re-render with it. */
function Freshness({ status: s }: { status: CarStatus }) {
  const now = useNow(15_000);
  const next = s.logging === false ? "logging paused" : s.nextPollAt != null ? `next reading ${inAbout(s.nextPollAt, now)}` : null;
  return <span className="caption">{[updatedAgo(s.updatedAt, now), next].filter(Boolean).join(" · ")}</span>;
}

/** Reads the car now instead of at its next scheduled reading. One billed request; a sleeping car
 *  is never woken (TeslaLink only checks it's still asleep). */
function RefreshButton({ vin }: { vin: string }) {
  const source = useSource();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const refresh = async () => {
    setBusy(true);
    setNote(null);
    try {
      const r = await api.refreshCar(vin);
      if (!r.refreshed) setNote(r.reason === "busy" ? "Already reading the car" : "Read moments ago");
      // An asleep car only gets a connection check, so its last full reading stays.
      else if (r.state === "asleep" || r.state === "offline") setNote(`${r.state === "asleep" ? "Asleep" : "Offline"}: not woken, last reading kept`);
      source.reload();
    } catch (e) {
      setNote((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      {note && <span className="caption" role="status">{note}</span>}
      <Button variant="secondary" className="tl-btn--sm" icon="refresh" onClick={() => void refresh()} disabled={busy}
        title="Read the car now. A sleeping car isn't woken: TeslaLink only checks it's still asleep.">
        {busy ? "Reading…" : "Refresh"}
      </Button>
    </>
  );
}

/** Wakes a sleeping car so it reports again (its next reading follows within a minute). Asks
 *  first: Tesla bills each wake, and an awake car uses a little battery until it sleeps again. */
function WakeButton({ vin, name }: { vin: string; name: string }) {
  const source = useSource();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const wake = async () => {
    if (!confirm(`Wake ${name}? Tesla bills each wake (about $0.02), and the car uses a little battery while it's awake. It falls asleep again on its own.`)) return;
    setBusy(true);
    setNote(null);
    try {
      const r = await api.wakeCar(vin);
      setNote(!r.scheduled ? "Woken. TeslaLink is reading the car right now; it shows here with the next reading"
        : r.state === "online" ? "Awake: the next reading comes within a minute or two"
        : "Waking: it takes up to 30 seconds; the next reading comes within a minute or two");
      source.reload();
    } catch (e) {
      setNote((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      {note && <span className="caption" role="status">{note}</span>}
      <Button variant="secondary" className="tl-btn--sm" icon="power" onClick={() => void wake()} disabled={busy}
        title="Wake the car so it reports again. Tesla bills each wake (about $0.02).">
        {busy ? "Waking…" : "Wake"}
      </Button>
    </>
  );
}

/** Everything else the latest reading says, grouped: what the car is doing (driving or charging),
 *  its battery, the cabin, tires and the car itself. The hero above has the battery level, range,
 *  locks, Sentry and temperatures, so they aren't repeated here. */
function RightNow({ snap, status, drive, f }: { snap: VehicleSnapshot; status: CarStatus; drive: Drive | null; f: Fmt }) {
  const driving = status.state === "driving";
  const plugged = snap.chargingState != null && snap.chargingState !== "Disconnected";
  const ac = snap.chargerVoltage != null && snap.chargerActualCurrent != null && snap.chargerActualCurrent > 0;
  return (
    <Panel title="Right now" aside={<span className="caption">As of {time(snap.timestamp)}</span>}>
      <div className="now-groups">
        {driving && (
          <Group label="Driving">
            <Readout label="Speed" value={snap.speedKmh != null ? Math.round(f.km(snap.speedKmh)) : DASH} unit={f.speedUnit} tone="ion" />
            <Readout label="Power" value={snap.powerKw != null ? Math.round(snap.powerKw) : DASH} unit="kW" tone={snap.powerKw != null && snap.powerKw < 0 ? "charge" : undefined} />
            <Readout label="Gear" value={gearName(snap.shiftState)} />
            <Readout label="Heading" value={snap.heading != null ? compass(snap.heading) : DASH} />
            {drive && <Readout label="This drive" value={f.distanceValue(drive.distanceKm)} unit={f.distanceUnit} />}
            {drive && <Readout label="Driving for" value={duration((snap.timestamp - drive.startDate) / 60_000)} />}
          </Group>
        )}
        {plugged && (
          <Group label={snap.chargingState === "Charging" ? "Charging" : "Plugged in"}>
            <Readout label="State" value={chargingWords(snap.chargingState)} tone={snap.chargingState === "Charging" ? "charge" : undefined} />
            <Readout label="Power" value={snap.chargerPowerKw != null ? Math.round(snap.chargerPowerKw) : DASH} unit="kW" />
            <Readout label="Supply" value={ac ? `${Math.round(snap.chargerVoltage!)} V · ${Math.round(snap.chargerActualCurrent!)} A` : snap.fastChargerPresent ? snap.fastChargerType ?? "DC" : DASH} />
            <Readout label="Added" value={f.energyValue(snap.chargeEnergyAddedKwh)} unit="kWh" />
            <Readout label="Limit" value={snap.chargeLimitSoc != null ? `${snap.chargeLimitSoc}%` : DASH} />
            <Readout label="To limit" value={snap.chargingState === "Charging" && snap.minutesToFullCharge != null ? duration(snap.minutesToFullCharge) : DASH} />
          </Group>
        )}
        {!plugged && (
          <Group label="Battery">
            {snap.estimatedRangeKm != null && <Readout label="Estimated" value={f.distanceValue(snap.estimatedRangeKm, 0)} unit={f.distanceUnit} />}
            <Readout label="Usable" value={snap.usableBatteryLevel != null ? `${snap.usableBatteryLevel}%` : DASH} />
            <Readout label="Charge limit" value={snap.chargeLimitSoc != null ? `${snap.chargeLimitSoc}%` : DASH} />
            <Readout label="Charge port" value={yesNo(snap.chargePortDoorOpen, "Open", "Closed")} tone={snap.chargePortDoorOpen ? "ion" : undefined} />
          </Group>
        )}
        <Group label="Cabin">
          <Readout label="Climate" value={snap.isClimateOn == null ? DASH : snap.isClimateOn ? (snap.isPreconditioning ? "Preconditioning" : "On") : "Off"} tone={snap.isClimateOn ? "ion" : undefined} />
          {keeperName(snap.climateKeeperMode) && <Readout label="Mode" value={keeperName(snap.climateKeeperMode)} tone="ion" />}
          <Readout label="Doors" value={anyDoorOpen(snap.doorsOpen) ? "Open" : "Closed"} tone={anyDoorOpen(snap.doorsOpen) ? "taillight" : undefined} />
          <Readout label="Trunks" value={trunkWords(snap)} tone={anyTrunkOpen(snap.doorsOpen) ? "taillight" : undefined} />
          <Readout label="Windows" value={yesNo(snap.windowsOpen, "Open", "Closed")} tone={snap.windowsOpen ? "amber" : undefined} />
          <Readout label="Driver" value={yesNo(snap.isUserPresent, "In the car", "Away")} />
        </Group>
        {snap.tirePressureBar && (
          <Group label="Tires">
            <Readout label="Front left" value={f.pressure(snap.tirePressureBar.frontLeft)} tone={lowTire(snap.tirePressureBar.frontLeft)} />
            <Readout label="Front right" value={f.pressure(snap.tirePressureBar.frontRight)} tone={lowTire(snap.tirePressureBar.frontRight)} />
            <Readout label="Rear left" value={f.pressure(snap.tirePressureBar.rearLeft)} tone={lowTire(snap.tirePressureBar.rearLeft)} />
            <Readout label="Rear right" value={f.pressure(snap.tirePressureBar.rearRight)} tone={lowTire(snap.tirePressureBar.rearRight)} />
          </Group>
        )}
        <Group label="Car">
          <Readout label="Odometer" value={f.distanceValue(snap.odometerKm, 0)} unit={f.distanceUnit} />
          <Readout label="Software" value={<span className="mono" style={{ fontSize: 15 }}>{snap.softwareVersion?.split(" ")[0] ?? DASH}</span>} />
          {updateWords(snap) && <Readout label="Update" value={updateWords(snap)} tone="amber" />}
          {status.sleepBlocker && status.state !== "asleep" && <Readout label="Awake because" value={capitalize(status.sleepBlocker)} tone="amber" />}
        </Group>
      </div>
    </Panel>
  );
}

/** More from Tesla, on request: Superchargers near the car with their free stalls, and the release
 *  notes of its software. Each is one billed request, and needs the car awake (it's never woken). */
function FromTesla({ vin, awake, f }: { vin: string; awake: boolean; f: Fmt }) {
  const [sites, setSites] = useState<ChargingSiteSummary[] | null>(null);
  const [notes, setNotes] = useState<ReleaseNoteSummary[] | null>(null);
  const [busy, setBusy] = useState<"chargers" | "notes" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const ask = async (kind: "chargers" | "notes") => {
    setBusy(kind);
    setError(null);
    try {
      if (kind === "chargers") setSites((await api.chargers(vin)).sites);
      else setNotes((await api.releaseNotes(vin)).notes);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };
  return (
    <Panel title="From Tesla" aside={<span className="caption">{awake ? "Asked only when you tap" : "Needs the car awake"}</span>}>
      <span style={{ display: "flex", gap: "var(--space-2)", flexWrap: "wrap" }}>
        <Button variant="secondary" className="tl-btn--sm" disabled={!awake || busy != null} onClick={() => void ask("chargers")}>
          {busy === "chargers" ? "Asking Tesla…" : "Nearby Superchargers"}
        </Button>
        <Button variant="secondary" className="tl-btn--sm" disabled={!awake || busy != null} onClick={() => void ask("notes")}>
          {busy === "notes" ? "Asking Tesla…" : "Release notes"}
        </Button>
      </span>
      {error && <Notice tone="taillight">{error}</Notice>}
      {sites && (sites.length ? (
        <div className="rows" style={{ margin: "0 calc(-1 * var(--space-4))" }}>
          {sites.map((s) => (
            <div key={`${s.kind}-${s.name}`} className="row">
              <span className="row__main">
                <span className="row__title">{s.name}</span>
                <span className="row__sub">{s.kind === "supercharger" ? "Supercharger" : "Destination charger"} · {f.distance(s.distanceKm, 1)}{s.closed ? " · closed" : ""}</span>
              </span>
              {s.totalStalls != null && (
                <span className="num" style={{ color: s.availableStalls ? "var(--charge)" : "var(--ink-muted)" }}>{s.availableStalls ?? DASH}/{s.totalStalls} free</span>
              )}
            </div>
          ))}
        </div>
      ) : <span className="caption">Tesla lists no chargers near the car.</span>)}
      {notes && (notes.length ? (
        <div className="stack" style={{ gap: "var(--space-3)" }}>
          {notes[0].version && <span className="tl-label">Software {notes[0].version}</span>}
          {notes.map((n) => (
            <div key={n.title}>
              <b>{n.title}</b>{n.subtitle && <span className="caption"> · {n.subtitle}</span>}
              {n.description && <p className="caption" style={{ margin: "4px 0 0", whiteSpace: "pre-line" }}>{n.description}</p>}
            </div>
          ))}
        </div>
      ) : <span className="caption">Tesla has no release notes for this software.</span>)}
    </Panel>
  );
}

function Group({ label, children }: { label: string; children: ReactNode }) {
  return (
    <section className="now-group">
      <h3 className="tl-label">{label}</h3>
      <div className="readouts">{children}</div>
    </section>
  );
}

/** Below 2.6 bar (about 38 psi) is worth a look; Tesla warns lower still. */
const lowTire = (bar: number | null | undefined): Tone | undefined => (bar != null && bar < 2.6 ? "amber" : undefined);
const yesNo = (v: boolean | null | undefined, yes: string, no: string) => (v == null ? DASH : v ? yes : no);
const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

const gearName = (g: VehicleSnapshot["shiftState"]) => (g == null ? DASH : ({ P: "Park", D: "Drive", R: "Reverse", N: "Neutral" } as Record<string, string>)[g] ?? g);

function chargingWords(s: VehicleSnapshot["chargingState"]): string {
  switch (s) {
    case "Charging": return "Charging";
    case "Complete": return "Complete";
    case "Stopped": return "Stopped";
    case "Starting": return "Starting";
    case "NoPower": return "No power";
    default: return DASH;
  }
}

function keeperName(mode: string | null | undefined): string | null {
  switch (mode) {
    case "dog": return "Dog mode";
    case "camp": return "Camp mode";
    case "on": return "Keep on";
    default: return null;
  }
}

function trunkWords(s: VehicleSnapshot): string {
  const d = s.doorsOpen;
  if (d.frontTrunk && d.rearTrunk) return "Both open";
  if (d.frontTrunk) return "Frunk open";
  if (d.rearTrunk) return "Trunk open";
  return "Closed";
}

/** A software update in the works, in words; null when there's none. */
function updateWords(s: VehicleSnapshot): string | null {
  switch (s.softwareUpdateStatus) {
    case "available": return "Available";
    case "scheduled": return "Scheduled";
    case "downloading": return s.softwareUpdateDownloadPercent ? `Downloading ${s.softwareUpdateDownloadPercent}%` : "Downloading";
    case "downloading_wifi_wait": return "Waiting for Wi-Fi";
    case "installing": return "Installing";
    default: return s.softwareUpdateStatus ? capitalize(s.softwareUpdateStatus.replace(/_/g, " ")) : null;
  }
}

function SessionChartsInline({ samples }: { samples: Parameters<typeof SessionCharts>[0]["samples"] }) {
  return <div style={{ marginTop: "var(--space-2)" }}><SessionCharts samples={samples} live tariff={null} compact /></div>;
}

function chipDetail(s: CarStatus, f: Fmt): string | undefined {
  const snap = s.snapshot;
  if (!snap) return undefined;
  if (s.state === "charging") return f.power(snap.chargerPowerKw);
  if (s.state === "driving") return f.speed(snap.speedKmh);
  if (s.state === "updating" && snap.softwareUpdateDownloadPercent != null) return `${snap.softwareUpdateDownloadPercent}%`;
  return undefined;
}

/** What's open, for the glance row: a door, the frunk or the trunk; null when all is shut. */
function openParts(s: VehicleSnapshot): string | null {
  const d = s.doorsOpen;
  if (anyDoorOpen(d)) return "Door";
  if (d.frontTrunk) return "Frunk";
  if (d.rearTrunk) return "Trunk";
  return null;
}

/** Where the car is: a named place, else its address now (OpenStreetMap), else the last drive's
 *  destination. */
/** The looked-up address when it was looked up within `meters` of where the car last reported
 *  (a failed or skipped lookup leaves an older one behind). */
function addressNear(snap: VehicleSnapshot | null, place: CarStatus["place"], meters: number): string | null {
  if (!place || snap?.latitude == null || snap.longitude == null) return null;
  return distanceMeters(place.lat, place.lon, snap.latitude, snap.longitude) <= meters ? place.address : null;
}

/** Roughly where a moving car is: addresses are looked up at most every 2 minutes while it
 *  drives, so a few kilometres of slack. */
function nearPlace(snap: VehicleSnapshot | null, place: CarStatus["place"]): string | null {
  return addressNear(snap, place, 3_000);
}

function whereParked(snap: VehicleSnapshot | null, fences: ReturnType<typeof fenceMap>, drives: { endDate?: number | null; endGeofenceID?: number | null; endAddress?: string | null; startDate: number }[], place: CarStatus["place"]): string | null {
  if (snap?.latitude != null && snap.longitude != null) {
    for (const g of fences.values()) {
      const dLat = (g.latitude - snap.latitude) * 111_320;
      const dLon = (g.longitude - snap.longitude) * 111_320 * Math.cos((snap.latitude * Math.PI) / 180);
      if (Math.hypot(dLat, dLon) <= g.radiusM) return g.name;
    }
  }
  // The poller looks the place up again once the car is 150 m from the last lookup.
  const address = addressNear(snap, place, 200);
  if (address) return address;
  const last = [...drives].filter((d) => d.endDate != null).sort((a, b) => b.startDate - a.startDate)[0];
  return last ? placeName(last.endGeofenceID, last.endAddress, fences) : null;
}
