// One charging session: the power curve, the battery climbing, what it added and what it cost.

import { useParams } from "react-router";
import { chargeIsDCFast, chargeIsOpen, chargingEfficiency, type ChargeSample, type Tariff } from "../core/models";
import { offPeakBands } from "../data/analytics";
import { usePrefs } from "../data/prefs";
import { useLoad } from "../data/source";
import { LineChart } from "../ui/charts";
import { Empty, PageHead, Panel, Readout } from "../ui/components";
import { DASH, duration, Fmt, time } from "../ui/format";
import { currencyOf, fenceMap, placeName } from "../ui/places";
import { RouteMap } from "../ui/RouteMap";

export function ChargeDetail() {
  const id = Number(useParams().id);
  const f = new Fmt(usePrefs().units);
  const { data, loading } = useLoad(async (s) => {
    const charge = await s.charge(id);
    if (!charge || charge.id == null) return null;
    // The owner's zone prices the time-of-use windows; without it, the browser's stands in.
    const [samples, fences, timeZone] = await Promise.all([s.samples(charge.id), s.geofences(), s.timeZone().catch(() => null)]);
    return { charge, samples, fences: fenceMap(fences), timeZone };
  }, [id]);

  if (loading && !data) return <div className="page" />;
  if (!data) return <div className="page"><PageHead back={{ to: "/charging", label: "Charging" }} title="Session not found" /></div>;

  const { charge: c, samples } = data;
  const fence = c.geofenceID != null ? data.fences.get(c.geofenceID) : undefined;
  const currency = currencyOf(c, data.fences);
  const day = new Date(c.startDate).toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" });
  const when = `${day} · ${time(c.startDate)}${c.endDate ? ` – ${time(c.endDate)}` : ""}`;
  const eff = chargingEfficiency(c);
  const rangeAdded = c.endRatedRangeKm != null && c.startRatedRangeKm != null ? c.endRatedRangeKm - c.startRatedRangeKm : null;

  return (
    <div className="page">
      <PageHead back={{ to: "/charging", label: "Charging" }} label={when}
        title={`${placeName(c.geofenceID, c.address, data.fences)}`} aside={<span className="tl-label">{chargeIsDCFast(c) ? `DC fast${c.fastChargerType && c.fastChargerType !== "DC" ? ` · ${c.fastChargerType}` : ""}` : "AC"}</span>} />
      <div className="grid-2 grid-2--stretch">
        <Panel title="Session">
          <div className="readouts" style={{ ["--cols" as string]: 2 }}>
            <Readout label="Added" value={`+${f.energyValue(c.energyAddedKwh)}`} unit="kWh" tone="charge" />
            <Readout label="From the wall" value={f.energyValue(c.energyUsedKwh)} unit="kWh" />
            <Readout label="Battery" value={`${c.startBatteryLevel ?? DASH} → ${c.endBatteryLevel ?? DASH}`} unit="%" />
            <Readout label="Range added" value={rangeAdded != null ? f.distanceValue(rangeAdded, 0) : DASH} unit={f.distanceUnit} />
            <Readout label="Max power" value={f.power(c.powerMaxKw)} />
            <Readout label="Duration" value={duration(c.durationMin)} />
            <Readout label="Efficiency" value={eff != null ? `${Math.round(eff * 100)}%` : DASH} />
            <Readout label="Cost" value={f.money(c.cost, currency)} />
          </div>
          {c.energyUsedKwh == null && !chargeIsDCFast(c) && (
            <span className="caption">Wall energy needs frequent samples. It shows up when the server reads the car often while it charges.</span>
          )}
          {fence?.tariff && <span className="caption">{tariffText(fence.tariff, f)}</span>}
        </Panel>
        <Panel flush title="Where">
          {c.latitude != null && c.longitude != null
            ? <RouteMap markers={[{ lat: c.latitude, lon: c.longitude, kind: "charge" }]} label={`Charging location: ${placeName(c.geofenceID, c.address, data.fences)}`} />
            : <Empty glyph="pin" title="No location">The car didn't report where it charged.</Empty>}
        </Panel>
      </div>
      <SessionCharts samples={samples} live={chargeIsOpen(c)} tariff={fence?.tariff ?? null} timeZone={data.timeZone} />
    </div>
  );
}

export function SessionCharts({ samples, live, tariff, timeZone, limit, compact }: {
  samples: ChargeSample[]; live: boolean; tariff: Tariff | null; limit?: number | null;
  /** The owner's time zone, which the tariff's off-peak windows are in (the server prices in it). */
  timeZone?: string | null;
  /** Just the power curve, without panels: for the Car screen's charging panel. */
  compact?: boolean;
}) {
  if (samples.length < 2) {
    return compact
      ? <span className="caption">The curve fills in as the server reads the car while it charges.</span>
      : <Panel title="Charging curve"><Empty glyph="charging" title="Not enough samples yet">The curve fills in as the server reads the car while it charges.</Empty></Panel>;
  }
  const t0 = samples[0].timestamp;
  const min = (t: number) => (t - t0) / 60_000;
  const span = min(samples[samples.length - 1].timestamp);
  const xTicks: [number, string][] = [[0, time(t0)], [span / 2, time(t0 + (span / 2) * 60_000)], [span, live ? "now" : time(t0 + span * 60_000)]];
  const bands = tariff ? offPeakBands(tariff, t0, samples[samples.length - 1].timestamp, timeZone).map((b) => ({ from: min(b.from), to: min(b.to), label: "Off-peak" })) : undefined;
  const power = samples.filter((s) => s.chargerPowerKw != null).map((s) => ({ x: min(s.timestamp), y: s.chargerPowerKw! }));
  if (compact) {
    return <LineChart series={[{ points: power, color: "var(--charge)", fill: true }]} liveEnd={live} xTicks={xTicks} bands={bands} height={160} label="Charging power so far, in kilowatts" />;
  }
  return (
    <div className="grid-2">
      <Panel title="Charging power" aside={<span className="tl-label">kW</span>}>
        <LineChart series={[{ points: power, color: "var(--charge)", fill: true }]}
          markMax liveEnd={live} xTicks={xTicks} bands={bands} label="Charging power over the session" />
      </Panel>
      <Panel title="Battery" aside={<span className="tl-label">%</span>}>
        <LineChart series={[{ points: samples.filter((s) => s.batteryLevel != null).map((s) => ({ x: min(s.timestamp), y: s.batteryLevel! })), color: "var(--steel)" }]}
          yMax={100} liveEnd={live} xTicks={xTicks} rules={limit != null ? [{ y: limit, label: `Limit ${limit}%` }] : undefined}
          label="Battery level over the session" />
      </Panel>
    </div>
  );
}

function tariffText(t: Tariff, f: Fmt): string {
  const unit = t.basis === "perMinute" ? "min" : "kWh";
  const base = `${f.money(t.pricePerUnit, t.currencyCode)} per ${unit}`;
  const tou = t.windows.length ? `, ${t.windows.map((w) => `${f.money(w.pricePerUnit, t.currencyCode)} ${hhmm(w.startMinute)}–${hhmm(w.endMinute)}`).join(", ")}` : "";
  const fee = t.sessionFee ? ` plus ${f.money(t.sessionFee, t.currencyCode)} per session` : "";
  return `Priced at ${base}${tou}${fee}.`;
}

const hhmm = (m: number) => `${String(Math.floor(m / 60) % 24).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
