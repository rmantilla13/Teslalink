// One drive: the route coloured by speed, the summary, and speed / power / elevation over the
// drive (Drive artboard).

import { useParams } from "react-router";
import { driveAverageSpeedKmh, driveEfficiencyWhPerKm, driveIsOpen, type Position } from "../core/models";
import { usePrefs } from "../data/prefs";
import { useLoad } from "../data/source";
import { LineChart, Legend } from "../ui/charts";
import { Empty, PageHead, Panel, Readout } from "../ui/components";
import { DASH, duration, Fmt, time } from "../ui/format";
import { fenceMap, placeName } from "../ui/places";
import { RouteMap } from "../ui/RouteMap";

export function DriveDetail() {
  const id = Number(useParams().id);
  const prefs = usePrefs();
  const f = new Fmt(prefs.units);
  const { data, loading } = useLoad(async (s) => {
    const drive = await s.drive(id);
    if (!drive || drive.id == null) return null;
    const [positions, fences] = await Promise.all([s.positions(drive.id), s.geofences()]);
    return { drive, positions, fences: fenceMap(fences) };
  }, [id]);

  if (loading && !data) return <div className="page" />;
  if (!data) return <div className="page"><PageHead back={{ to: "/drives", label: "Drives" }} title="Drive not found" /></div>;

  const { drive: d, positions } = data;
  const open = driveIsOpen(d);
  const from = placeName(d.startGeofenceID, d.startAddress, data.fences);
  const to = open ? "Driving now" : placeName(d.endGeofenceID, d.endAddress, data.fences);
  const day = new Date(d.startDate).toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" });
  const when = `${day} · ${time(d.startDate)}${d.endDate ? ` – ${time(d.endDate)}` : ""}`;
  const t0 = positions[0]?.timestamp ?? d.startDate;
  const minutes = (p: Position) => (p.timestamp - t0) / 60_000;
  const xTicks = timeTicks(positions, t0);

  const speed = positions.filter((p) => p.speedKmh != null).map((p) => ({ x: minutes(p), y: f.km(p.speedKmh!) }));
  const power = positions.filter((p) => p.powerKw != null);
  const elevation = positions.filter((p) => p.elevationM != null).map((p) => ({ x: minutes(p), y: f.meters(p.elevationM!) }));
  const elevLo = elevation.length ? Math.min(...elevation.map((p) => p.y)) : null;
  const elevHi = elevation.length ? Math.max(...elevation.map((p) => p.y)) : null;
  const topSpeed = d.speedMaxKmh ?? (speed.length ? Math.max(...positions.map((p) => p.speedKmh ?? 0)) : null);

  return (
    <div className="page">
      <PageHead back={{ to: "/drives", label: "Drives" }} label={when} title={`${from} → ${to}`} />
      <div className="grid-2 grid-2--stretch">
        <Panel flush aside={<span className="mono caption">0 – {f.speed(topSpeed)}</span>} title="Route">
          {positions.length > 1 || (d.routePreview?.length ?? 0) > 1
            ? <RouteMap positions={positions} route={d.routePreview}
                markers={[
                  ...(d.startLatitude != null && d.startLongitude != null ? [{ lat: d.startLatitude, lon: d.startLongitude, kind: "start" as const }] : []),
                  ...(!open && d.endLatitude != null && d.endLongitude != null ? [{ lat: d.endLatitude, lon: d.endLongitude, kind: "end" as const }] : []),
                ]}
                label={`Route from ${from} to ${to}, coloured by speed`} />
            : <Empty glyph="route" title="No route recorded">The car didn't report its position during this drive.</Empty>}
        </Panel>
        <Panel title={open ? "So far" : "Summary"}>
          <div className="readouts" style={{ ["--cols" as string]: 2 }}>
            <Readout label="Distance" value={f.distanceValue(d.distanceKm)} unit={f.distanceUnit} />
            <Readout label="Duration" value={duration(d.durationMin)} />
            <Readout label="Avg speed" value={f.speed(driveAverageSpeedKmh(d))} />
            <Readout label="Top speed" value={f.speed(topSpeed)} />
            <Readout label="Energy" value={f.energyValue(d.energyUsedKwh)} unit="kWh" />
            <Readout label="Efficiency" value={f.efficiencyValue(driveEfficiencyWhPerKm(d))} unit={f.efficiencyUnit} tone="charge" />
            <Readout label="Battery" value={d.startBatteryLevel != null ? `${d.startBatteryLevel} → ${d.endBatteryLevel ?? DASH}` : DASH} unit="%" />
            <Readout label="Ascent" value={f.elevation(d.ascentM)} />
            <Readout label="Outside" value={f.temperature(d.outsideTempAvgC)} />
            <Readout label="Odometer" value={f.distanceValue(d.endOdometerKm ?? d.startOdometerKm, 0)} unit={f.distanceUnit} />
          </div>
          {d.isInferred && <span className="caption">Reconstructed from sparse readings: the server wasn't following the car while it drove.</span>}
        </Panel>
      </div>
      <Panel title="Speed" aside={<span className="tl-label">{f.speedUnit}</span>}>
        <LineChart series={[{ points: speed, color: "var(--ion)", fill: true }]} markMax xTicks={xTicks} liveEnd={open}
          label={`Speed over the drive, top speed ${f.speed(topSpeed)}`} />
      </Panel>
      <div className="grid-2">
        <Panel title="Power" aside={<Legend items={[{ color: "var(--ion)", label: "Drive" }, { color: "var(--charge)", label: "Regen" }]} />}>
          <LineChart
            series={[
              { points: power.map((p) => ({ x: minutes(p), y: Math.max(0, p.powerKw!) })), color: "var(--ion)", fill: true },
              { points: power.map((p) => ({ x: minutes(p), y: Math.min(0, p.powerKw!) })), color: "var(--charge)", glow: false },
            ]}
            xTicks={xTicks} formatY={(v) => `${Math.round(v)}`}
            label="Power drawn and regenerated over the drive, in kilowatts" />
        </Panel>
        <Panel title="Elevation" aside={<span className="mono caption">{elevLo != null ? `${Math.round(elevLo)} – ${Math.round(elevHi!)} ${f.elevationUnit}` : DASH}</span>}>
          <LineChart series={[{ points: elevation, color: "var(--steel)", fill: true }]} yMin={elevLo != null ? Math.floor(elevLo) : undefined} xTicks={xTicks}
            label={`Elevation profile${elevLo != null ? ` from ${Math.round(elevLo)} to ${Math.round(elevHi!)} ${f.elevationUnit}` : ""}`} />
        </Panel>
      </div>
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
