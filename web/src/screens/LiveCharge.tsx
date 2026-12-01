// Live charging: the session in progress, refreshed as the server reads the car.

import { chargeIsDCFast, chargeIsOpen } from "../core/models";
import { usePrefs } from "../data/prefs";
import { useLoad } from "../data/source";
import { BatteryBar, Empty, PageHead, Panel, Readout, StateChip } from "../ui/components";
import { DASH, duration, Fmt, time, updatedAgo } from "../ui/format";
import { currencyOf, fenceMap, placeName } from "../ui/places";
import { useSelectedVin } from "../ui/Shell";
import { SessionCharts } from "./ChargeDetail";

export function LiveCharge() {
  const { vin } = useSelectedVin();
  const f = new Fmt(usePrefs().units);
  const { data } = useLoad(async (s) => {
    if (!vin) return null;
    const [status, charges, fences, timeZone] = await Promise.all([
      s.status(vin), s.charges(vin, { from: Date.now() - 3 * 86_400_000 }), s.geofences(), s.timeZone().catch(() => null),
    ]);
    // Only while the car charges: an open session at any other time hasn't been closed yet.
    const live = status.state === "charging" ? charges.find(chargeIsOpen) ?? null : null;
    const samples = live?.id != null ? await s.samples(live.id) : [];
    return { status, live, samples, fences: fenceMap(fences), timeZone };
  }, [vin]);

  if (!data) return <div className="page" />;
  const { status, live, samples } = data;
  const snap = status.snapshot;
  if (!live) {
    return (
      <div className="page">
        <PageHead back={{ to: "/charging", label: "Charging" }} title="Live charging" />
        <Panel><Empty glyph="charging" title="Not charging right now">When the car starts charging, its curve and cost show up here as they happen.</Empty></Panel>
      </div>
    );
  }
  const fence = live.geofenceID != null ? data.fences.get(live.geofenceID) : undefined;
  return (
    <div className="page">
      <PageHead back={{ to: "/charging", label: "Charging" }} label={`Started ${time(live.startDate)} · ${updatedAgo(status.updatedAt).toLowerCase()}`}
        title={placeName(live.geofenceID, live.address, data.fences)} aside={<StateChip state="charging" detail={f.power(snap?.chargerPowerKw)} />} />
      <div className="grid-2 grid-2--stretch">
        <Panel hero>
          {snap?.batteryLevel != null && (
            <BatteryBar level={snap.batteryLevel} limit={snap.chargeLimitSoc} charging
              aside={snap.minutesToFullCharge != null && <span className="caption">{snap.chargeLimitSoc ?? 100}% in <span className="num" style={{ color: "var(--ink)" }}>{duration(snap.minutesToFullCharge)}</span></span>} />
          )}
          <div className="readouts readouts--ruled" style={{ ["--cols" as string]: 3 }}>
            <Readout label="Added" value={`+${f.energyValue(live.energyAddedKwh)}`} unit="kWh" tone="charge" />
            <Readout label="Range added" value={live.startRatedRangeKm != null && snap?.ratedRangeKm != null ? f.distanceValue(snap.ratedRangeKm - live.startRatedRangeKm, 0) : DASH} unit={f.distanceUnit} />
            <Readout label="Cost so far" value={f.money(live.cost, currencyOf(live, data.fences))} />
          </div>
        </Panel>
        <Panel title="Charger">
          <div className="readouts" style={{ ["--cols" as string]: 2 }}>
            <Readout label="Power" value={snap?.chargerPowerKw != null ? Math.round(snap.chargerPowerKw) : DASH} unit="kW" />
            <Readout label="Type" value={chargeIsDCFast(live) ? "DC fast" : "AC"} />
            <Readout label="Voltage" value={snap?.chargerVoltage != null ? Math.round(snap.chargerVoltage) : DASH} unit="V" />
            <Readout label="Current" value={snap?.chargerActualCurrent != null ? Math.round(snap.chargerActualCurrent) : DASH} unit="A" />
            <Readout label="Phases" value={snap?.chargerPhases ?? DASH} />
            <Readout label="Outside" value={f.temperature(snap?.outsideTempC)} />
          </div>
          <span className="mono caption">{snap?.chargerVoltage != null && snap.chargerActualCurrent != null ? `${f.energy(live.energyAddedKwh)} · ${Math.round(snap.chargerActualCurrent)} A · ${Math.round(snap.chargerVoltage)} V` : ""}</span>
        </Panel>
      </div>
      <SessionCharts samples={samples} live tariff={fence?.tariff ?? null} timeZone={data.timeZone} limit={snap?.chargeLimitSoc} />
    </div>
  );
}
