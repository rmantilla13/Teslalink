// Drives: the last seven days in numbers, then every drive grouped by day (Drives artboard).

import { useState } from "react";
import { Link } from "react-router";
import { driveIsOpen, type Drive, type Geofence, type RecordID } from "../core/models";
import { weekStats } from "../data/analytics";
import { byListedDesc, driveListedAt, driveSketch, shownDurationMin, shownEfficiencyWhPerKm, typicalEfficiency, withShownEnergy } from "../data/drives";
import { usePrefs } from "../data/prefs";
import { useLoad } from "../data/source";
import { Empty, PageHead, Panel, StatTile } from "../ui/components";
import { approx, dayLabel, duration, efficiencyCoverage, efficiencyTone, Fmt, startTime, windowText } from "../ui/format";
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
    return { drives: drives.map((d) => withShownEnergy(d, vehicle?.efficiencyKwhPerKm)), fences: fenceMap(fences), vehicle };
  }, [vin, days]);

  if (!data) return <div className="page"><PageHead title="Drives" /></div>;
  const drives = [...data.drives].sort(byListedDesc);
  // A rolling seven days, not the calendar week.
  const week = weekStats(drives, [], Date.now() - 7 * DAY);
  const typical = typicalEfficiency(drives);

  // An inferred drive goes under the day it was found, not the day the car was last seen parked.
  const groups = new Map<string, Drive[]>();
  for (const d of drives) {
    const key = new Date(driveListedAt(d)).toDateString();
    groups.set(key, [...(groups.get(key) ?? []), d]);
  }

  return (
    <div className="page">
      <PageHead label={data.vehicle?.displayName} title="Drives" />
      <div className="tiles tiles--4">
        <StatTile label="Last 7 days" value={f.distanceValue(week.distanceKm, 0)} unit={f.distanceUnit} />
        <StatTile label="Drives" value={week.driveCount} />
        <StatTile label="Energy" value={approx(f.energyValue(week.energyUsedKwh), week.energyEstimated)} unit="kWh" />
        <StatTile label="Efficiency" value={approx(f.efficiencyValue(week.efficiencyWhPerKm), week.energyEstimated)} unit={f.efficiencyUnit} tone="charge"
          note={efficiencyCoverage(f, week.energyDistanceKm, week.distanceKm, week.efficiencyWhPerKm)} />
      </div>
      {drives.length === 0 ? (
        <Panel><Empty glyph="driving" title="No drives yet">Drives appear here after the car has been driven with FZERO connected.</Empty></Panel>
      ) : (
        <div>
          {[...groups.entries()].map(([key, list]) => (
            <section key={key}>
              <div className="group-head">
                <span className="tl-label">{dayLabel(driveListedAt(list[0]), Date.now(), true)}</span>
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
  const eff = shownEfficiencyWhPerKm(d);
  const tone = efficiencyTone(eff, typical);
  const sketch = driveSketch(d);
  // An inferred drive was never seen moving: when it left and how long it took aren't known.
  const when = d.isInferred && d.endDate != null
    ? `Time unknown (${windowText(d.startDate, d.endDate)})`
    : `${startTime(d.startDate, d.startEstimated)} · ${duration(shownDurationMin(d))}`;
  return (
    <Link className="row" to={`/drives/${d.id}`}>
      <span className="row__thumb tl-cut" style={{ ["--cut" as string]: "var(--chamfer-sm)" }}><RouteSketch points={sketch.points} dashed={sketch.dashed} /></span>
      <span className="row__main">
        <span className="row__title">{from} → {to}</span>
        <span className="row__sub">{when}</span>
      </span>
      <span className="row__value">{f.distanceValue(d.distanceKm)}<span className="tl-readout__unit">{f.distanceUnit}</span></span>
      <span className="row__aside" style={{ color: tone ? `var(--${tone})` : "var(--ink-muted)" }}>{approx(f.efficiency(eff), d.energyEstimated)}</span>
    </Link>
  );
}
