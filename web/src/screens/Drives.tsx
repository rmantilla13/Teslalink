// Drives: this week's numbers, then every drive grouped by day (Drives artboard).

import { useState } from "react";
import { Link } from "react-router";
import { driveEfficiencyWhPerKm, driveIsOpen, type Drive, type Geofence, type RecordID } from "../core/models";
import { usePrefs } from "../data/prefs";
import { useLoad } from "../data/source";
import { Empty, PageHead, Panel, StatTile } from "../ui/components";
import { dayLabel, duration, efficiencyTone, Fmt, time } from "../ui/format";
import { fenceMap, placeName } from "../ui/places";
import { RouteSketch } from "../ui/RouteMap";
import { useSelectedVin } from "../ui/Shell";

const DAY = 86_400_000;

export function Drives() {
  const { vin } = useSelectedVin();
  const prefs = usePrefs();
  const f = new Fmt(prefs.units);
  const [days, setDays] = useState(60);
  const { data } = useLoad(async (s) => {
    if (!vin) return null;
    const [drives, fences, vehicle] = await Promise.all([
      s.drives(vin, { from: Date.now() - days * DAY }), s.geofences(), s.vehicles().then((v) => v.find((x) => x.vin === vin) ?? null),
    ]);
    return { drives, fences: fenceMap(fences), vehicle };
  }, [vin, days]);

  if (!data) return <div className="page"><PageHead title="Drives" /></div>;
  const drives = [...data.drives].sort((a, b) => b.startDate - a.startDate);
  const weekStart = Date.now() - 7 * DAY;
  const week = drives.filter((d) => d.startDate >= weekStart && !driveIsOpen(d));
  const weekKm = week.reduce((s, d) => s + (d.distanceKm ?? 0), 0);
  const weekKwh = week.reduce((s, d) => s + (d.energyUsedKwh ?? 0), 0);
  const typical = typicalEfficiency(drives);

  const groups = new Map<string, Drive[]>();
  for (const d of drives) {
    const key = new Date(d.startDate).toDateString();
    groups.set(key, [...(groups.get(key) ?? []), d]);
  }

  return (
    <div className="page">
      <PageHead label={data.vehicle?.displayName} title="Drives" />
      <div className="tiles tiles--4">
        <StatTile label="This week" value={f.distanceValue(weekKm, 0)} unit={f.distanceUnit} />
        <StatTile label="Drives" value={week.length} />
        <StatTile label="Energy" value={f.energyValue(weekKwh)} unit="kWh" />
        <StatTile label="Efficiency" value={weekKm > 1 ? f.efficiencyValue((weekKwh * 1000) / weekKm) : "–"} unit={f.efficiencyUnit} tone="charge" />
      </div>
      {drives.length === 0 ? (
        <Panel><Empty glyph="driving" title="No drives yet">Drives appear here after the car has been driven with TeslaLink connected.</Empty></Panel>
      ) : (
        <div>
          {[...groups.entries()].map(([key, list]) => (
            <section key={key}>
              <div className="group-head">
                <span className="tl-label">{dayLabel(list[0].startDate, Date.now(), true)}</span>
                <span className="mono caption">{f.distance(list.reduce((s, d) => s + (d.distanceKm ?? 0), 0))}</span>
              </div>
              <Panel flush lightbar={false}>
                <div className="rows">
                  {list.map((d) => <DriveRow key={d.id} drive={d} fences={data.fences} f={f} typical={typical} />)}
                </div>
              </Panel>
            </section>
          ))}
          <div style={{ display: "flex", justifyContent: "center", paddingTop: "var(--space-4)" }}>
            <button className="tl-btn tl-btn--ghost tl-cut" type="button" onClick={() => setDays((d) => d + 90)}>Show earlier drives</button>
          </div>
        </div>
      )}
    </div>
  );
}

export function DriveRow({ drive: d, fences, f, typical }: { drive: Drive; fences: Map<RecordID, Geofence>; f: Fmt; typical: number | null }) {
  const from = placeName(d.startGeofenceID, d.startAddress, fences);
  const to = driveIsOpen(d) ? "Driving now" : placeName(d.endGeofenceID, d.endAddress, fences);
  const eff = driveEfficiencyWhPerKm(d);
  const tone = efficiencyTone(eff, typical);
  return (
    <Link className="row" to={`/drives/${d.id}`}>
      <span className="row__thumb tl-cut" style={{ ["--cut" as string]: "var(--chamfer-sm)" }}><RouteSketch points={d.routePreview ?? []} /></span>
      <span className="row__main">
        <span className="row__title">{from} → {to}</span>
        <span className="row__sub">{time(d.startDate)} · {duration(d.durationMin)}{d.isInferred ? " · reconstructed" : ""}</span>
      </span>
      <span className="row__value">{f.distanceValue(d.distanceKm)}<span className="tl-readout__unit">{f.distanceUnit}</span></span>
      <span className="row__aside" style={{ color: tone ? `var(--${tone})` : "var(--ink-muted)" }}>{f.efficiency(eff)}</span>
    </Link>
  );
}

/** The median efficiency of recent drives, the yardstick for colouring a drive's efficiency. */
export function typicalEfficiency(drives: Drive[]): number | null {
  const v = drives.map(driveEfficiencyWhPerKm).filter((x): x is number => x != null).sort((a, b) => a - b);
  return v.length ? v[Math.floor(v.length / 2)] : null;
}
