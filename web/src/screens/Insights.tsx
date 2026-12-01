// Insights: distance, efficiency and cost for a period; efficiency by temperature; battery health;
// parked drain (Insights artboard).

import { useState } from "react";
import type { Drive } from "../core/models";
import { degradation, efficiencyByTemperature, parkedDrain, periodTotals } from "../data/analytics";
import { driveListedAt, withShownEnergy } from "../data/drives";
import { usePrefs } from "../data/prefs";
import { useLoad } from "../data/source";
import { BarChart, Legend, LineChart, ScatterChart, type Bar } from "../ui/charts";
import { Empty, PageHead, Panel, Segmented, StatTile } from "../ui/components";
import { approx, DASH, efficiencyCoverage, Fmt } from "../ui/format";
import { currencyFor, fenceMap } from "../ui/places";
import { useSelectedVin } from "../ui/Shell";

type Period = "7 days" | "30 days" | "Year" | "All";
const PERIODS: readonly Period[] = ["7 days", "30 days", "Year", "All"];
const DAY = 86_400_000;
const periodStart = (p: Period, now: number) => (p === "7 days" ? now - 7 * DAY : p === "30 days" ? now - 30 * DAY : p === "Year" ? now - 365 * DAY : 0);

export function Insights() {
  const { vin } = useSelectedVin();
  const f = new Fmt(usePrefs().units);
  const [period, setPeriod] = useState<Period>("30 days");
  const { data } = useLoad(async (s) => {
    if (!vin) return null;
    const [vehicle, drives, charges, states, fences] = await Promise.all([
      s.vehicles().then((v) => v.find((x) => x.vin === vin) ?? null), s.drives(vin), s.charges(vin), s.states(vin, { from: Date.now() - 90 * DAY }), s.geofences(),
    ]);
    return { vehicle, drives: drives.map((d) => withShownEnergy(d, vehicle?.efficiencyKwhPerKm)), charges, states, fences: fenceMap(fences) };
  }, [vin]);

  if (!data) return <div className="page"><PageHead title="Insights" /></div>;
  const now = Date.now();
  const from = periodStart(period, now);
  // Drives count by when they're listed: an inferred drive by when it was found.
  const drives = data.drives.filter((d) => driveListedAt(d) >= from && d.endDate != null);
  const charges = data.charges.filter((c) => c.startDate >= from && c.endDate != null);
  const totals = periodTotals(drives, charges);
  // Costs are in the currency of the places' prices.
  const currency = currencyFor(charges, data.fences);
  const costPerKm = totals.cost != null && totals.distanceKm > 1 ? totals.cost / totals.distanceKm : null;

  const bars = distanceBars(drives, period, from === 0 ? Math.min(now, ...data.drives.map(driveListedAt)) : from, now, f);
  const avg = bars.length ? bars.reduce((s, b) => s + b.value, 0) / bars.length : null;
  const temp = efficiencyByTemperature(data.drives.filter((d) => driveListedAt(d) >= from));
  const health = degradation(data.charges, data.vehicle?.efficiencyKwhPerKm ?? null);
  const drain = parkedDrain(data.states, data.drives.filter((d) => d.startDate >= from), data.charges.filter((c) => c.startDate >= from));

  return (
    <div className="page">
      <PageHead label={data.vehicle?.displayName} title="Insights" aside={<Segmented label="Period" options={PERIODS} value={period} onChange={setPeriod} />} />
      <div className="tiles tiles--4">
        <StatTile label="Distance" value={f.distanceValue(totals.distanceKm, 0)} unit={f.distanceUnit} />
        <StatTile label="Efficiency" value={approx(f.efficiencyValue(totals.efficiencyWhPerKm), totals.energyEstimated)} unit={f.efficiencyUnit} tone="charge"
          note={efficiencyCoverage(f, totals.energyDistanceKm, totals.distanceKm, totals.efficiencyWhPerKm)} />
        <StatTile label="Charging cost" value={f.money(totals.cost, currency)} note={totals.cost == null ? "Set prices on your places" : undefined} />
        <StatTile label={`Cost per ${f.distanceUnit}`} value={costPerKm != null ? f.money(costPerKm / f.km(1), currency) : DASH} />
      </div>
      <div className="grid-2">
        <Panel title={period === "Year" || period === "All" ? "Distance by month" : "Distance by day"}
          aside={avg != null && <span className="mono caption">avg {avg.toFixed(1)} {f.distanceUnit}</span>}>
          <BarChart bars={bars} average={avg} label="Distance driven per period"
            formatY={(v) => `${Math.round(v)}`} />
        </Panel>
        <Panel title="Efficiency vs temperature" aside={<span className="tl-label">{f.efficiencyUnit}</span>}>
          {temp.points.length >= 3 ? (
            <>
              <ScatterChart points={temp.points.map((p) => ({ x: f.celsius(p.tempC), y: f.whPerKm(p.whPerKm), weight: p.km }))}
                trend={temp.trend.map((p) => ({ x: f.celsius(p.tempC), y: f.whPerKm(p.whPerKm) }))}
                xTicks={xTempTicks(temp.points.map((p) => f.celsius(p.tempC)), f)} label="Efficiency of each drive by outside temperature" />
              <span className="caption">Bigger dots are longer drives.{temp.coldPenalty != null && temp.coldPenalty > 0.05
                ? ` Below ${f.degrees(5)} you use about ${Math.round(temp.coldPenalty * 100)}% more energy per ${f.distanceUnit}.` : ""}</span>
            </>
          ) : <Empty glyph="insights" title="Not enough drives yet">This fills in once a few drives with temperature readings are logged.</Empty>}
        </Panel>
        <Panel title="Battery health" aside={health.healthPercent != null && <span className="mono caption">{health.healthPercent.toFixed(1)}%</span>}>
          {health.points.length >= 2 ? (
            <>
              <LineChart series={[{ points: health.points.map((p) => ({ x: p.t, y: f.km(p.rangeAt100Km) })), color: "var(--steel)", fill: true }]}
                yMin={Math.floor(Math.min(...health.points.map((p) => f.km(p.rangeAt100Km))) * 0.97)}
                xTicks={monthTicks(health.points.map((p) => p.t))} label="Projected range at 100 percent over time" />
              <span className="caption">
                {health.healthPercent != null ? `${health.healthPercent.toFixed(1)}% of the first logged range at 100%.` : ""}
                {health.usableKwh != null ? ` Estimated usable capacity ${health.usableKwh.toFixed(1)} kWh.` : ""}
              </span>
            </>
          ) : <Empty glyph="charging" title="Needs a few charges">Battery health is estimated from how much range each charge adds.</Empty>}
        </Panel>
        <Panel title="Parked drain" aside={<Legend items={[{ color: "var(--sleep)", label: "Slept" }, { color: "var(--amber)", label: "Kept awake" }]} />}>
          {drain.periods.length ? (
            <>
              <BarChart label="Range lost per day for recent parking periods" formatY={(v) => `${Math.round(v)}`}
                bars={drain.periods.slice(-14).map((p) => ({
                  label: new Date(p.start).toLocaleDateString(undefined, { day: "numeric", month: "numeric" }), value: f.km(p.kmPerDay),
                  color: p.slept === false ? "var(--amber)" : "var(--sleep)", title: `${f.distance(p.kmPerDay)} per day${p.slept === false ? ", kept awake" : ""}`,
                }))}
                color="var(--sleep)" />
              <span className="caption">{drain.kmPerDay != null ? `${f.distance(drain.kmPerDay)} per day on average while parked.` : ""} {drain.note ?? ""}</span>
            </>
          ) : <Empty glyph="asleep" title="No long stops yet">Parked drain needs stops of a few hours between drives.</Empty>}
        </Panel>
      </div>
    </div>
  );
}

function distanceBars(drives: Drive[], period: Period, from: number, now: number, f: Fmt): Bar[] {
  const monthly = period === "Year" || period === "All";
  const buckets = new Map<string, { label: string; value: number; t: number }>();
  const keyOf = (t: number) => { const d = new Date(t); return monthly ? `${d.getFullYear()}-${d.getMonth()}` : d.toDateString(); };
  const start = new Date(from); start.setHours(0, 0, 0, 0); if (monthly) start.setDate(1);
  for (let d = new Date(start); d.getTime() <= now; monthly ? d.setMonth(d.getMonth() + 1) : d.setDate(d.getDate() + 1)) {
    const label = monthly ? d.toLocaleDateString(undefined, { month: "short" }) : d.toLocaleDateString(undefined, period === "7 days" ? { weekday: "short" } : { day: "numeric" });
    buckets.set(keyOf(d.getTime()), { label, value: 0, t: d.getTime() });
  }
  for (const d of drives) {
    const b = buckets.get(keyOf(driveListedAt(d)));
    if (b) b.value += d.distanceKm ?? 0;
  }
  const list = [...buckets.values()];
  return list.map((b, i) => ({ label: b.label, value: f.km(b.value), highlight: i === list.length - 1, title: f.distance(b.value) }));
}

function xTempTicks(temps: number[], f: Fmt): [number, string][] {
  const lo = Math.min(...temps), hi = Math.max(...temps);
  return [[lo, `${Math.round(lo)}${f.temperatureUnit}`], [hi, `${Math.round(hi)}${f.temperatureUnit}`]];
}

function monthTicks(ts: number[]): [number, string][] {
  const lo = Math.min(...ts), hi = Math.max(...ts);
  const fmt = (t: number) => new Date(t).toLocaleDateString(undefined, { month: "short", year: "2-digit" });
  return [[lo, fmt(lo)], [hi, fmt(hi)]];
}
