// One drive: the route coloured by speed, the summary, and speed / power / elevation over the
// drive (Drive artboard). What the car didn't report is shown as such: a start it was first seen
// past is "about" a time and dashed on the map, and an inferred drive (seen parked in two places,
// never moving) has a window instead of a time and a dashed line instead of a route.

import { useParams } from "react-router";
import { driveAverageSpeedKmh, driveIsOpen, type Position } from "../core/models";
import { driveListedAt, driveRoute, hasElevation, maxRegenKw, rangeUsedKm, shownDurationMin, shownEfficiencyWhPerKm, shownEnergyKwh, withShownEnergy } from "../data/drives";
import { usePrefs } from "../data/prefs";
import { useLoad } from "../data/source";
import { LineChart, Legend } from "../ui/charts";
import { Empty, PageHead, Panel, Readout } from "../ui/components";
import { approx, DASH, duration, Fmt, startTime, time, windowText } from "../ui/format";
import { fenceMap, placeName } from "../ui/places";
import { RouteMap } from "../ui/RouteMap";

export function DriveDetail() {
  const id = Number(useParams().id);
  const prefs = usePrefs();
  const f = new Fmt(prefs.units);
  const { data, loading } = useLoad(async (s) => {
    const stored = await s.drive(id);
    if (!stored || stored.id == null) return null;
    const [positions, fences, vehicle] = await Promise.all([
      s.positions(stored.id), s.geofences(), s.vehicles().then((v) => v.find((x) => x.vin === stored.vin) ?? null),
    ]);
    return { drive: withShownEnergy(stored, vehicle?.efficiencyKwhPerKm), positions, fences: fenceMap(fences) };
  }, [id]);

  if (loading && !data) return <div className="page" />;
  if (!data) return <div className="page"><PageHead back={{ to: "/drives", label: "Drives" }} title="Drive not found" /></div>;

  const { drive: d } = data;
  const open = driveIsOpen(d);
  const inferred = d.isInferred;
  const from = placeName(d.startGeofenceID, d.startAddress, data.fences);
  const to = open ? "Driving now" : placeName(d.endGeofenceID, d.endAddress, data.fences);
  const day = new Date(driveListedAt(d)).toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" });
  const when = inferred && d.endDate != null
    ? `${day} · time unknown (${windowText(d.startDate, d.endDate)})`
    : `${day} · ${startTime(d.startDate, d.startEstimated)}${d.endDate ? ` – ${time(d.endDate)}` : ""}`;
  const { seen, unseen } = driveRoute(d, data.positions);
  // The charts follow what the car reported; an estimated start has no speed, power or elevation.
  const positions = seen;
  const t0 = positions[0]?.timestamp ?? d.startDate;
  const minutes = (p: Position) => (p.timestamp - t0) / 60_000;
  const xTicks = timeTicks(positions, t0);

  const speed = positions.filter((p) => p.speedKmh != null).map((p) => ({ x: minutes(p), y: f.km(p.speedKmh!) }));
  const power = positions.filter((p) => p.powerKw != null);
  const elevation = positions.filter((p) => p.elevationM != null).map((p) => ({ x: minutes(p), y: f.meters(p.elevationM!) }));
  const elevLo = elevation.length ? Math.min(...elevation.map((p) => p.y)) : null;
  const elevHi = elevation.length ? Math.max(...elevation.map((p) => p.y)) : null;
  const showElevation = hasElevation(d, data.positions);
  const topSpeed = d.speedMaxKmh ?? (speed.length ? Math.max(...positions.map((p) => p.speedKmh ?? 0)) : null);
  const rangeUsed = rangeUsedKm(d);
  const markers = [
    ...(d.startLatitude != null && d.startLongitude != null ? [{ lat: d.startLatitude, lon: d.startLongitude, kind: "start" as const }] : []),
    ...(!open && d.endLatitude != null && d.endLongitude != null ? [{ lat: d.endLatitude, lon: d.endLongitude, kind: "end" as const }] : []),
  ];

  const powerPanel = (
    <Panel title="Power" aside={<Legend items={[{ color: "var(--ion)", label: "Drive" }, { color: "var(--charge)", label: "Regen" }]} />}>
      <LineChart
        series={[
          { points: power.map((p) => ({ x: minutes(p), y: Math.max(0, p.powerKw!) })), color: "var(--ion)", fill: true },
          { points: power.map((p) => ({ x: minutes(p), y: Math.min(0, p.powerKw!) })), color: "var(--charge)", glow: false },
        ]}
        xTicks={xTicks} formatY={(v) => `${Math.round(v)}`}
        label="Power drawn and regenerated over the drive, in kilowatts" />
    </Panel>
  );

  return (
    <div className="page">
      <PageHead back={{ to: "/drives", label: "Drives" }} label={when} title={`${from} → ${to}`} />
      <div className="grid-2 grid-2--stretch">
        <Panel flush aside={inferred ? undefined : <span className="mono caption">0 – {f.speed(topSpeed)}</span>} title="Route">
          {seen.length > 1 || (d.routePreview?.length ?? 0) > 1 || unseen.length > 0
            ? <RouteMap positions={seen} route={d.routePreview} unseen={unseen} markers={markers}
                label={inferred
                  ? `Where the car was parked before and after a drive that wasn't followed, ${from} and ${to}, joined by a dashed line`
                  : `Route from ${from} to ${to}, coloured by speed${unseen.length ? "; the dashed part wasn't reported" : ""}`} />
            : <Empty glyph="route" title="No route recorded">The car didn't report its position during this drive.</Empty>}
        </Panel>
        <Panel title={open ? "So far" : "Summary"}>
          <div className="readouts" style={{ ["--cols" as string]: 2 }}>
            <Readout label="Distance" value={f.distanceValue(d.distanceKm)} unit={f.distanceUnit} />
            <Readout label="Duration" value={duration(shownDurationMin(d))} />
            <Readout label="Avg speed" value={f.speed(driveAverageSpeedKmh(d))} />
            <Readout label="Top speed" value={f.speed(topSpeed)} />
            <Readout label="Energy" value={approx(f.energyValue(shownEnergyKwh(d)), d.energyEstimated)} unit="kWh" />
            <Readout label="Efficiency" value={approx(f.efficiencyValue(shownEfficiencyWhPerKm(d)), d.energyEstimated)} unit={f.efficiencyUnit} tone="charge" />
            <Readout label="Battery" value={d.startBatteryLevel != null ? `${d.startBatteryLevel} → ${d.endBatteryLevel ?? DASH}` : DASH} unit="%" />
            <Readout label="Range used" value={f.distanceValue(rangeUsed, 0)} unit={rangeUsed != null ? f.distanceUnit : undefined} />
            <Readout label="Max power" value={f.power(d.powerMaxKw != null && d.powerMaxKw > 0 ? d.powerMaxKw : null)} />
            <Readout label="Max regen" value={f.power(maxRegenKw(d))} />
            {showElevation && <Readout label="Ascent" value={f.elevation(d.ascentM)} />}
            {showElevation && <Readout label="Descent" value={f.elevation(d.descentM)} />}
            <Readout label="Outside" value={f.temperature(d.outsideTempAvgC)} />
            <Readout label="Odometer" value={f.distanceValue(d.endOdometerKm ?? d.startOdometerKm, 0)} unit={f.distanceUnit} />
          </div>
          {inferred && <span className="caption">The car was seen parked in one place, then in another, but never moving: when it drove and how long it took aren't known.</span>}
          {!inferred && d.startEstimated && <span className="caption">The car was first seen already moving. The drive starts where it was last parked, at an estimated time.</span>}
          {!inferred && d.energyEstimated && shownEnergyKwh(d) != null && (
            <span className="caption">Energy (≈) is estimated: from the model's typical consumption until the car has charged enough to learn its own, or from a start battery reading worked out from the rest of the drive.</span>
          )}
        </Panel>
      </div>
      {!inferred && (
        <>
          <Panel title="Speed" aside={<span className="tl-label">{f.speedUnit}</span>}>
            <LineChart series={[{ points: speed, color: "var(--ion)", fill: true }]} markMax xTicks={xTicks} liveEnd={open}
              label={`Speed over the drive, top speed ${f.speed(topSpeed)}`} />
          </Panel>
          {showElevation ? (
            <div className="grid-2">
              {powerPanel}
              <Panel title="Elevation" aside={<span className="mono caption">{elevLo != null ? `${Math.round(elevLo)} – ${Math.round(elevHi!)} ${f.elevationUnit}` : DASH}</span>}>
                <LineChart series={[{ points: elevation, color: "var(--steel)", fill: true }]} yMin={elevLo != null ? Math.floor(elevLo) : undefined} xTicks={xTicks}
                  label={`Elevation profile${elevLo != null ? ` from ${Math.round(elevLo)} to ${Math.round(elevHi!)} ${f.elevationUnit}` : ""}`} />
              </Panel>
            </div>
          ) : powerPanel}
        </>
      )}
    </div>
  );
}

/** Start, middle and end clock times along a drive's minutes axis. */
export function timeTicks(points: { timestamp: number }[], t0: number): [number, string][] {
  if (points.length < 2) return [];
  const last = points[points.length - 1].timestamp;
  const span = (last - t0) / 60_000;
  return [0, span / 2, span].map((m) => [m, time(t0 + m * 60_000)]);
}
