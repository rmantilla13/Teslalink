// Charging: the running session first, this month's totals, then every session by day.

import { useState } from "react";
import { Link } from "react-router";
import { chargeIsDCFast, chargeIsOpen, type ChargeSession, type Geofence, type RecordID } from "../core/models";
import { usePrefs } from "../data/prefs";
import { useLoad } from "../data/source";
import { Empty, PageHead, Panel, StatTile, StateChip } from "../ui/components";
import { Glyph } from "../ui/Glyph";
import { dayLabel, duration, Fmt, time } from "../ui/format";
import { fenceMap, placeName } from "../ui/places";
import { useSelectedVin } from "../ui/Shell";

const DAY = 86_400_000;

export function currencyOf(c: ChargeSession, fences: Map<RecordID, Geofence>): string {
  return (c.geofenceID != null ? fences.get(c.geofenceID)?.tariff?.currencyCode : undefined) ?? "USD";
}

export function Charging() {
  const { vin } = useSelectedVin();
  const f = new Fmt(usePrefs().units);
  const [days, setDays] = useState(90);
  const { data } = useLoad(async (s) => {
    if (!vin) return null;
    const [charges, fences, vehicle, status] = await Promise.all([
      s.charges(vin, { from: Date.now() - days * DAY }), s.geofences(), s.vehicles().then((v) => v.find((x) => x.vin === vin) ?? null), s.status(vin),
    ]);
    return { charges, fences: fenceMap(fences), vehicle, status };
  }, [vin, days]);

  if (!data) return <div className="page"><PageHead title="Charging" /></div>;
  const charges = [...data.charges].sort((a, b) => b.startDate - a.startDate);
  // Only while the car charges: an open session at any other time hasn't been closed yet.
  const live = data.status.state === "charging" ? charges.find(chargeIsOpen) : undefined;
  const monthStart = (() => { const d = new Date(); d.setDate(1); d.setHours(0, 0, 0, 0); return d.getTime(); })();
  const month = charges.filter((c) => c.startDate >= monthStart && !chargeIsOpen(c));
  const kwh = month.reduce((s, c) => s + (c.energyAddedKwh ?? 0), 0);
  const cost = month.reduce((s, c) => s + (c.cost ?? 0), 0);
  const dcShare = kwh > 0 ? month.filter(chargeIsDCFast).reduce((s, c) => s + (c.energyAddedKwh ?? 0), 0) / kwh : null;
  const currency = month.find((c) => c.cost != null) ? currencyOf(month.find((c) => c.cost != null)!, data.fences) : "USD";

  const groups = new Map<string, ChargeSession[]>();
  for (const c of charges.filter((c) => !chargeIsOpen(c))) {
    const key = new Date(c.startDate).toDateString();
    groups.set(key, [...(groups.get(key) ?? []), c]);
  }

  return (
    <div className="page">
      <PageHead label={data.vehicle?.displayName} title="Charging" />
      {live && (
        <Panel hero title="Charging now" glyph="charging" aside={<StateChip state="charging" detail={f.power(live.powerMaxKw)} />}>
          <Link className="row" to="/charging/live" style={{ background: "transparent", padding: 0 }}>
            <span className="row__main">
              <span className="row__title">{placeName(live.geofenceID, live.address, data.fences)}</span>
              <span className="row__sub">Started {time(live.startDate)} · {live.startBatteryLevel ?? "–"}% → {live.endBatteryLevel ?? "–"}%</span>
            </span>
            <span className="row__value tl-tone-charge">+{f.energyValue(live.energyAddedKwh)}<span className="tl-readout__unit">kWh</span></span>
            <Glyph name="chevron-right" />
          </Link>
        </Panel>
      )}
      <div className="tiles tiles--4">
        <StatTile label="This month" value={f.energyValue(kwh)} unit="kWh" tone="charge" />
        <StatTile label="Cost" value={f.money(month.some((c) => c.cost != null) ? cost : null, currency)} />
        <StatTile label="Sessions" value={month.length} />
        <StatTile label="Fast charging" value={dcShare == null ? "–" : `${Math.round(dcShare * 100)}%`} note="of energy added" />
      </div>
      {groups.size === 0 && !live ? (
        <Panel><Empty glyph="charging" title="No charging sessions yet">Sessions appear here once the car has charged with TeslaLink connected.</Empty></Panel>
      ) : (
        <div>
          {[...groups.entries()].map(([key, list]) => (
            <section key={key}>
              <div className="group-head">
                <span className="tl-label">{dayLabel(list[0].startDate, Date.now(), true)}</span>
                <span className="mono caption">+{f.energy(list.reduce((s, c) => s + (c.energyAddedKwh ?? 0), 0))}</span>
              </div>
              <Panel flush lightbar={false}>
                <div className="rows">{list.map((c) => <ChargeRow key={c.id} charge={c} fences={data.fences} f={f} />)}</div>
              </Panel>
            </section>
          ))}
          <div style={{ display: "flex", justifyContent: "center", paddingTop: "var(--space-4)" }}>
            <button className="tl-btn tl-btn--ghost tl-cut" type="button" onClick={() => setDays((d) => d + 180)}>Show earlier sessions</button>
          </div>
        </div>
      )}
    </div>
  );
}

export function ChargeRow({ charge: c, fences, f }: { charge: ChargeSession; fences: Map<RecordID, Geofence>; f: Fmt }) {
  return (
    <Link className="row" to={`/charging/${c.id}`}>
      <span className="row__main">
        <span className="row__title">{placeName(c.geofenceID, c.address, fences)}<span className="muted"> · {chargeIsDCFast(c) ? "DC" : "AC"}</span></span>
        <span className="row__sub">{time(c.startDate)} · {duration(c.durationMin)} · {c.startBatteryLevel ?? "–"}% → {c.endBatteryLevel ?? "–"}%</span>
      </span>
      <span className="row__value tl-tone-charge">+{f.energyValue(c.energyAddedKwh)}<span className="tl-readout__unit">kWh</span></span>
      <span className="row__aside muted">{f.money(c.cost, currencyOf(c, fences))}</span>
    </Link>
  );
}
