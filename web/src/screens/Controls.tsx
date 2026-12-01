// The owner's car controls on the Car screen: each button sends one signed command through the
// server (api/vehicles/command.ts), which checks it's the owner and their car, asks Tesla, and
// records it. The list of commands and what each needs come from the server, so the two can't
// disagree. Buttons send straight away, without a confirmation dialog (the owner's choice,
// 2026-12-01); for unlocking, the frunk and trunk, Sentry off and venting the windows the request
// still carries an explicit `confirmed` flag, which the server requires so nothing sends those by
// accident.

import { useCallback, useEffect, useState, type ReactNode } from "react";
import type { VehicleSnapshot } from "../core/models";
import { api, ApiError, NO_ANSWER, type CommandAnswer, type ControlCommand, type ControlGroup, type ControlsResponse } from "../data/api";
import { Button, Notice, Panel } from "../ui/components";
import type { GlyphName } from "../ui/Glyph";
import { dayLabel, type Fmt, time } from "../ui/format";
import { WakeButton } from "./WakeButton";

const GLYPH: Partial<Record<string, GlyphName>> = {
  lock: "lock", unlock: "unlock", sentry_on: "sentry-on", sentry_off: "sentry-off", flash_lights: "lights", honk: "horn",
  climate_on: "fan", climate_off: "fan", vent_windows: "vent", close_windows: "vent",
  charge_start: "charge-start", charge_stop: "charge-stop", charge_port_open: "charge-port", charge_port_close: "charge-port",
  frunk_open: "frunk", trunk_open: "trunk-open", trunk_close: "trunk-close",
};

const GROUPS: { id: ControlGroup; label: string }[] = [
  { id: "security", label: "Security" },
  { id: "climate", label: "Climate" },
  { id: "charging", label: "Charging" },
  { id: "closures", label: "Frunk and trunk" },
];

/** Commands with their own input instead of a plain button. */
const WITH_INPUT = new Set(["set_temps", "set_charge_limit"]);

const OUTCOME_WORDS: Record<CommandAnswer["outcome"], string> = {
  pending: "Sending", ok: "Done", failed: "The car said no", maybe: "May have run", not_paired: "Key not on the car",
  asleep: "Car asleep", refused: "Refused", error: "Didn't work",
};

export function Controls({ vin, name, snap, logging, asleep, f, onDone }: {
  vin: string; name: string; snap: VehicleSnapshot | null; logging: boolean; asleep: boolean; f: Fmt; onDone: () => void;
}) {
  const [data, setData] = useState<ControlsResponse | null>(null);
  const [hidden, setHidden] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [result, setResult] = useState<{ label: string; answer: CommandAnswer } | null>(null);
  // In the units the person reads; converted to Celsius when sent.
  const [temp, setTemp] = useState(() => String(Math.round(f.celsius(21))));
  const [limit, setLimit] = useState(() => snap?.chargeLimitSoc ?? 80);

  const load = useCallback(async () => {
    try {
      setData(await api.controls(vin));
      setLoadError(null);
    } catch (e) {
      // Not the owner (or the server has no controls yet): no panel at all.
      if (e instanceof ApiError && (e.status === 403 || e.status === 404)) setHidden(true);
      else setLoadError((e as Error).message);
    }
  }, [vin]);
  useEffect(() => { void load(); }, [load]);

  if (hidden) return null;
  if (!data) {
    return loadError ? <Panel title="Controls"><Notice tone="taillight">{loadError}</Notice></Panel> : null;
  }

  /** `changesCar`: a real command (not Check connection). Only those refresh the car's state after
   *  they're done, and only for those does a missing answer mean "may have run". */
  const run = async (label: string, changesCar: boolean, send: () => Promise<CommandAnswer>) => {
    setBusy(label);
    setResult(null);
    try {
      const answer = await send();
      setResult({ label, answer });
      if (answer.outcome === "ok" && changesCar) onDone();
    } catch (e) {
      // No answer at all: the request may have reached the server and the car anyway.
      const lost = changesCar && (!(e instanceof ApiError) || e.status === NO_ANSWER);
      setResult({ label, answer: lost
        ? { outcome: "maybe", detail: "TeslaLink's server didn't answer, so the command may or may not have run. Check the car and Recent before sending it again." }
        : { outcome: "error", detail: (e as Error).message } });
    } finally {
      setBusy(null);
      void load();
    }
  };

  const send = (c: ControlCommand, params: { celsius?: number; percent?: number } = {}) => {
    void run(c.label, true, () => api.command(vin, c.name, { ...params, confirmed: c.confirm ? true : undefined }));
  };

  const byName = new Map(data.commands.map((c) => [c.name, c]));
  const tempCmd = byName.get("set_temps");
  const limitCmd = byName.get("set_charge_limit");
  const celsius = f.units === "metric" ? Number(temp) : ((Number(temp) - 32) * 5) / 9;
  const tempOk = temp.trim() !== "" && Number.isFinite(celsius) && celsius >= 15 && celsius <= 28;

  const button = (c: ControlCommand) => (
    <Button key={c.name} variant="secondary" className="tl-btn--sm" icon={GLYPH[c.name]}
      disabled={!data.ready || !c.available || busy != null} title={c.available ? undefined : c.why ?? undefined}
      onClick={() => send(c)}>
      {busy === c.label ? "Sending…" : c.label}
    </Button>
  );

  const asleepWords = logging
    ? "The car is asleep. Commands need it awake: wake it, then try again."
    : "Logging is paused for this car, so TeslaLink can't wake it or read it. Turn logging on in Settings › Tesla accounts first.";

  return (
    <Panel title="Controls" aside={<span className="caption">Each tap is one signed command</span>}>
      {loadError && <Notice tone="taillight">{loadError}</Notice>}
      {!data.ready && data.problem && <Notice tone="amber">{data.problem}</Notice>}
      {data.ready && asleep && (
        <Notice tone="ion">{asleepWords}{logging && <> <WakeButton vin={vin} name={name} /></>}</Notice>
      )}

      <div className="controls">
        {GROUPS.map((g) => {
          const cmds = data.commands.filter((c) => c.group === g.id && !WITH_INPUT.has(c.name));
          if (cmds.length === 0 && !(g.id === "climate" && tempCmd) && !(g.id === "charging" && limitCmd)) return null;
          // Why some of the group can't be used, shown (a disabled button's tooltip can't be reached on a phone).
          const why = data.ready ? data.commands.find((c) => c.group === g.id && !c.available && c.why)?.why : null;
          return (
            <section key={g.id} className="controls__group" aria-label={g.label}>
              <span className="tl-label">{g.label}</span>
              <span className="caption">{groupState(g.id, snap)}</span>
              {why && <span className="caption" style={{ color: "var(--amber)" }}>{why}</span>}
              <div className="controls__row">{cmds.map(button)}</div>
              {g.id === "climate" && tempCmd && (
                <div className="controls__row">
                  <label className="input tl-cut controls__input">
                    <input type="number" inputMode="decimal" aria-label={`Cabin temperature in ${f.temperatureUnit}`}
                      min={f.units === "metric" ? 15 : 59} max={f.units === "metric" ? 28 : 82} step={f.units === "metric" ? 0.5 : 1}
                      value={temp} onChange={(e) => setTemp(e.target.value)} />
                  </label>
                  <span className="caption">{f.temperatureUnit}</span>
                  <Button variant="secondary" className="tl-btn--sm" icon="thermometer"
                    disabled={!data.ready || !tempCmd.available || busy != null || !tempOk}
                    onClick={() => send(tempCmd, { celsius: Math.round(celsius * 2) / 2 })}>
                    {busy === tempCmd.label ? "Sending…" : tempCmd.label}
                  </Button>
                  {!tempOk && <span className="caption">Between {f.temperature(15)} and {f.temperature(28)}</span>}
                </div>
              )}
              {g.id === "charging" && limitCmd && (
                <div className="controls__row">
                  <input type="range" className="controls__range" min={50} max={100} step={1} value={limit}
                    aria-label="Charge limit" onChange={(e) => setLimit(Number(e.target.value))} />
                  <span className="num" style={{ minWidth: 44 }}>{limit}%</span>
                  <Button variant="secondary" className="tl-btn--sm" icon="charging"
                    disabled={!data.ready || !limitCmd.available || busy != null} title={limitCmd.available ? undefined : limitCmd.why ?? undefined}
                    onClick={() => send(limitCmd, { percent: limit })}>
                    {busy === limitCmd.label ? "Sending…" : limitCmd.label}
                  </Button>
                </div>
              )}
            </section>
          );
        })}
      </div>

      {/* Always mounted, so screen readers announce each answer as it appears. */}
      <div role="status" aria-live="polite">
        {result && <Answer label={result.label} answer={result.answer} pairingUrl={data.pairingUrl} asleepWords={asleepWords}
          wake={logging ? <WakeButton vin={vin} name={name} /> : null} />}
      </div>

      <div className="controls__row">
        <Button variant="ghost" className="tl-btn--sm" icon="key" disabled={!data.ready || busy != null}
          title="Asks the car whether it knows TeslaLink's key. Nothing changes on the car."
          onClick={() => void run("Check connection", false, () => api.checkConnection(vin))}>
          {busy === "Check connection" ? "Checking…" : "Check connection"}
        </Button>
        <a className="caption" href={data.pairingUrl} target="_blank" rel="noreferrer">Add TeslaLink's key to a car</a>
      </div>

      {data.history.length > 0 && (
        <div className="stack" style={{ gap: "var(--space-2)" }}>
          <span className="tl-label">Recent</span>
          <div className="rows" style={{ margin: "0 calc(-1 * var(--space-4))" }}>
            {data.history.slice(0, 5).map((h) => (
              <div key={h.id} className="row">
                <span className="row__main">
                  <span className="row__title">{h.label}</span>
                  <span className="row__sub">{OUTCOME_WORDS[h.outcome]}{h.detail ? ` · ${h.detail}` : ""}</span>
                </span>
                <span className="row__aside">{when(h.requestedAt)}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </Panel>
  );
}

/** "4:12 PM" today, "Yesterday 4:12 PM", "Tue 4:12 PM". */
const when = (t: number) => (dayLabel(t) === "Today" ? time(t) : `${dayLabel(t)} ${time(t)}`);

/** Joins a detail sentence from the server, with or without its own full stop. */
const sentence = (s: string) => (/[.!?]$/.test(s.trim()) ? s.trim() : `${s.trim()}.`);

/** What happened, in words, with the next step when there is one. */
function Answer({ label, answer, pairingUrl, asleepWords, wake }: {
  label: string; answer: CommandAnswer; pairingUrl: string; asleepWords: string; wake: ReactNode;
}) {
  const { outcome, detail } = answer;
  if (outcome === "ok") return <Notice tone="ion">{label}: done{detail ? ` (${detail})` : ""}.</Notice>;
  if (outcome === "not_paired") {
    return (
      <Notice tone="amber">
        The car doesn't know TeslaLink's key yet. On your phone, open <a href={pairingUrl} target="_blank" rel="noreferrer">{pairingUrl.replace(/^https:\/\//, "")}</a> and
        approve it in the Tesla app, then try again.
      </Notice>
    );
  }
  if (outcome === "asleep") return <Notice tone="amber">{asleepWords}{wake && <> {wake}</>}</Notice>;
  if (outcome === "maybe") return <Notice tone="amber">{label}: {sentence(detail || "it may or may not have run")} Check the car before sending it again.</Notice>;
  if (outcome === "failed") return <Notice tone="taillight">{label}: the car said no ({detail.replace(/\.$/, "")}).</Notice>;
  return <Notice tone="taillight">{label} didn't work: {sentence(detail || "unknown error")}</Notice>;
}

/** The latest reading's state for a group, so the right button is easy to pick. */
function groupState(group: ControlGroup, s: VehicleSnapshot | null): string {
  if (!s) return "State appears after the next reading";
  const yes = (v: boolean | null | undefined, on: string, off: string) => (v == null ? null : v ? on : off);
  const parts: (string | null)[] =
    group === "security" ? [yes(s.locked, "Locked", "Unlocked"), yes(s.sentryMode, "Sentry on", "Sentry off")]
    : group === "climate" ? [yes(s.isClimateOn, "Climate on", "Climate off"), yes(s.windowsOpen, "a window is open", "windows closed")]
    : group === "charging" ? [s.chargingState ?? null, s.chargeLimitSoc != null ? `limit ${s.chargeLimitSoc}%` : null, yes(s.chargePortDoorOpen, "port open", "port closed")]
    : [yes(s.doorsOpen?.frontTrunk, "Frunk open", "Frunk closed"), yes(s.doorsOpen?.rearTrunk, "trunk open", "trunk closed")];
  const text = parts.filter(Boolean).join(" · ");
  return text ? `As of the last reading: ${text}` : "As of the last reading";
}
