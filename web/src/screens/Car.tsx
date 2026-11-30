// Car: the car and its battery, what it's doing now, recent drives and the week in numbers
// (Main and iPad artboards).

import { Link } from "react-router";
import { anyDoorOpen, anyTrunkOpen, chargeIsOpen, driveIsOpen, vehicleModelName, type VehicleSnapshot } from "../core/models";
import { batteryHealthPercent, weekStats } from "../data/analytics";
import { usePrefs } from "../data/prefs";
import { useLoad, type CarStatus } from "../data/source";
import { BatteryBar, ButtonLink, Empty, PageHead, Panel, Readout, StatTile, StateChip } from "../ui/components";
import { VehicleVisual } from "../ui/CarRender";
import { DASH, duration, Fmt, updatedAgo } from "../ui/format";
import { fenceMap, placeName } from "../ui/places";
import { RouteMap } from "../ui/RouteMap";
import { useSelectedVin } from "../ui/Shell";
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
    const live = charges.find(chargeIsOpen) ?? null;
    const samples = live?.id != null ? await s.samples(live.id) : [];
    return { vehicle, status, drives, charges, live, samples, fences: fenceMap(fences) };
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
  const place = whereParked(snap, data.fences, data.drives);
  const week = weekStats(data.drives, data.charges, Date.now() - 7 * DAY);
  const health = batteryHealthPercent(data.charges, vehicle.efficiencyKwhPerKm ?? null);
  const recent = [...data.drives].sort((a, b) => b.startDate - a.startDate).slice(0, 4);
  const typical = typicalEfficiency(data.drives);

  return (
    <div className="page">
      <PageHead
        label={[config ? vehicleModelName[config.model] : null, config?.trimBadging, place].filter(Boolean).join(" · ") || undefined}
        title={vehicle.displayName}
        aside={<><span className="caption">{updatedAgo(status.updatedAt)}</span><StateChip state={status.state} detail={chipDetail(status, f)} /></>}
      />
      <div className="grid-2 grid-2--stretch">
        <Panel hero>
          <VehicleVisual vin={vehicle.vin} config={config} name={vehicle.displayName} charging={charging} portOpen={snap?.chargePortDoorOpen ?? false} />
          {snap?.batteryLevel != null ? (
            <BatteryBar level={snap.batteryLevel} limit={snap.chargeLimitSoc} charging={charging}
              aside={charging && snap.minutesToFullCharge != null
                ? <span className="caption">{snap.chargeLimitSoc ?? 100}% in <span className="num" style={{ color: "var(--ink)" }}>{duration(snap.minutesToFullCharge)}</span></span>
                : <Readout label="Rated range" value={f.distanceValue(snap.ratedRangeKm, 0)} unit={f.distanceUnit} />} />
          ) : (
            <span className="caption">Battery level appears after the car next reports.</span>
          )}
          <div className="readouts readouts--ruled">
            <Readout label={charging ? "Range" : "Rated"} value={f.distanceValue(snap?.ratedRangeKm, 0)} unit={f.distanceUnit} />
            <Readout label="Inside" value={f.degrees(snap?.insideTempC)} />
            <Readout label="Sentry" value={snap?.sentryMode == null ? DASH : snap.sentryMode ? "On" : "Off"} tone={snap?.sentryMode ? "amber" : undefined} />
            <Readout label={snap && (anyDoorOpen(snap.doorsOpen) || anyTrunkOpen(snap.doorsOpen)) ? "Open" : "Locked"}
              value={snap && (anyDoorOpen(snap.doorsOpen) || anyTrunkOpen(snap.doorsOpen)) ? openParts(snap) : snap?.locked == null ? DASH : snap.locked ? "Yes" : "No"}
              tone={snap && (anyDoorOpen(snap.doorsOpen) || anyTrunkOpen(snap.doorsOpen) || snap.locked === false) ? "taillight" : undefined} />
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
          <Panel flush title={status.state === "driving" ? "On the road" : `Parked${place ? ` · ${place}` : ""}`}>
            <RouteMap markers={[{ lat: snap.latitude, lon: snap.longitude, kind: "car" }]} label={`${vehicle.displayName}'s location`} />
          </Panel>
        ) : (
          <Panel title="Location"><Empty glyph="pin" title="Location not known yet">It appears after the car next reports its position.</Empty></Panel>
        )}
      </div>

      <div className="grid-2">
        <Panel flush title="Recent drives" aside={<Link to="/drives">See all</Link>}>
          {recent.length ? (
            <div className="rows">{recent.map((d) => <DriveRow key={d.id} drive={d} fences={data.fences} f={f} typical={typical} />)}</div>
          ) : (
            <Empty glyph="driving" title="No drives yet">They'll appear here after the next drive.</Empty>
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
      {snap && (
        <Panel title="Car details" lightbar={false}>
          <div className="readouts">
            <Readout label="Odometer" value={f.distanceValue(snap.odometerKm, 0)} unit={f.distanceUnit} />
            <Readout label="Outside" value={f.temperature(snap.outsideTempC)} />
            <Readout label="Climate" value={snap.isClimateOn == null ? DASH : snap.isClimateOn ? (snap.isPreconditioning ? "Preconditioning" : "On") : "Off"} tone={snap.isClimateOn ? "ion" : undefined} />
            <Readout label="Software" value={<span className="mono" style={{ fontSize: 15 }}>{snap.softwareVersion?.split(" ")[0] ?? DASH}</span>} />
          </div>
          {snap.tirePressureBar && (
            <div className="readouts readouts--ruled">
              <Readout label="Front left" value={f.pressure(snap.tirePressureBar.frontLeft)} tone={lowTire(snap.tirePressureBar.frontLeft)} />
              <Readout label="Front right" value={f.pressure(snap.tirePressureBar.frontRight)} tone={lowTire(snap.tirePressureBar.frontRight)} />
              <Readout label="Rear left" value={f.pressure(snap.tirePressureBar.rearLeft)} tone={lowTire(snap.tirePressureBar.rearLeft)} />
              <Readout label="Rear right" value={f.pressure(snap.tirePressureBar.rearRight)} tone={lowTire(snap.tirePressureBar.rearRight)} />
            </div>
          )}
          {status.sleepBlocker && status.state !== "asleep" && <span className="caption">Not sleeping: {status.sleepBlocker}.</span>}
        </Panel>
      )}
      {data.drives.some(driveIsOpen) && <span className="caption">A drive is in progress; its totals update as the car reports.</span>}
    </div>
  );
}

/** Below 2.6 bar (about 38 psi) is worth a look; Tesla warns lower still. */
const lowTire = (bar: number | null | undefined) => (bar != null && bar < 2.6 ? "amber" as const : undefined);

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

function openParts(s: VehicleSnapshot): string {
  const d = s.doorsOpen;
  if (anyDoorOpen(d)) return "Door";
  if (d.frontTrunk) return "Frunk";
  if (d.rearTrunk) return "Trunk";
  return DASH;
}

/** Where the car is parked: a place's name, else the last drive's destination. */
function whereParked(snap: VehicleSnapshot | null, fences: ReturnType<typeof fenceMap>, drives: { endDate?: number | null; endGeofenceID?: number | null; endAddress?: string | null; startDate: number }[]): string | null {
  if (snap?.latitude != null && snap.longitude != null) {
    for (const g of fences.values()) {
      const dLat = (g.latitude - snap.latitude) * 111_320;
      const dLon = (g.longitude - snap.longitude) * 111_320 * Math.cos((snap.latitude * Math.PI) / 180);
      if (Math.hypot(dLat, dLon) <= g.radiusM) return g.name;
    }
  }
  const last = [...drives].filter((d) => d.endDate != null).sort((a, b) => b.startDate - a.startDate)[0];
  return last ? placeName(last.endGeofenceID, last.endAddress, fences) : null;
}
