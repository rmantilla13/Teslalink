// Settings: display, the server's setup and Tesla accounts, places and their electricity prices,
// and your data.

import { useState, type ReactNode } from "react";
import type { Geofence, Tariff } from "../core/models";
import { setPrefs, usePrefs, type ThemePref } from "../data/prefs";
import { useLoad, useSource } from "../data/source";
import { Button, Empty, Notice, PageHead, Panel, Segmented } from "../ui/components";
import { Fmt, type UnitSystem } from "../ui/format";
import { photoURL, VEHICLE_PHOTOS } from "../ui/vehiclePhotos";
import { Connection } from "./Connection";

export function Settings({ email }: { email: string | null }) {
  const prefs = usePrefs();
  return (
    <div className="page">
      <PageHead title="Settings" />
      <div className="grid-2">
        <div className="stack">
          <Panel title="Display">
            <Setting label="Units">
              <Segmented<UnitSystem> label="Units" options={["metric", "imperial"]} value={prefs.units}
                format={(u) => (u === "metric" ? "km, °C" : "mi, °F")} onChange={(units) => setPrefs({ units })} />
            </Setting>
            <Setting label="Theme">
              <Segmented<ThemePref> label="Theme" options={["system", "dark", "light"]} value={prefs.theme}
                format={(t) => ({ system: "System", dark: "Night", light: "Daylight" })[t]} onChange={(theme) => setPrefs({ theme })} />
            </Setting>
          </Panel>
          <Connection email={email} />
          <DataPanel />
          <PhotoCredits />
        </div>
        <Places />
      </div>
    </div>
  );
}

function Setting({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "var(--space-3)", flexWrap: "wrap" }}>
      <span>{label}</span>{children}
    </div>
  );
}

function DataPanel() {
  const source = useSource();
  const [busy, setBusy] = useState(false);
  const exportAll = async () => {
    setBusy(true);
    try {
      const json = await source.exportJSON();
      const url = URL.createObjectURL(new Blob([json], { type: "application/json" }));
      const a = Object.assign(document.createElement("a"), { href: url, download: `teslalink-${new Date().toISOString().slice(0, 10)}.json` });
      a.click();
      URL.revokeObjectURL(url);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Panel title="Your data">
      <span className="caption">Every drive, charging session, position and place as one JSON file.</span>
      <div><Button variant="secondary" onClick={exportAll} disabled={busy}>{busy ? "Preparing…" : "Export all data (JSON)"}</Button></div>
    </Panel>
  );
}

/** Where the car images come from (vehiclePhotos.ts), with credits for the photos. The Model X photo
 *  is CC BY-SA 4.0, which needs its author, source, licence and changes shown; the CC0 ones are
 *  credited anyway. */
function PhotoCredits() {
  const link = (href: string, text: string) => <a href={href} target="_blank" rel="noreferrer">{text}</a>;
  return (
    <Panel title="Credits" lightbar={false}>
      <span className="caption">
        A Model 3 or Model Y is shown in its own paint by Tesla's configurator, in its own wheels when TeslaLink knows them. Other cars,
        which the configurator can't draw, and any car until it has reported its paint, get a photo of their model from Wikimedia
        Commons, with the background removed and scaled down. Maps and street addresses are © OpenStreetMap contributors (addresses
        looked up with Nominatim). Icons are from Lucide (ISC licence). Tesla and its model names are trademarks of Tesla, Inc.; TeslaLink isn't affiliated with Tesla.
      </span>
      <ul className="credits">
        {Object.values(VEHICLE_PHOTOS).map((p) => (
          <li key={p.key}>
            <img src={photoURL(p)} width={p.width} height={p.height} alt="" loading="lazy" decoding="async" />
            <span>
              <b>{p.label}</b>
              <span className="caption">
                {link(p.source, p.title)} by {p.author}, {link(p.licenseUrl, p.license)}.{p.license !== "CC0" && ` ${p.changes}`}
              </span>
            </span>
          </li>
        ))}
      </ul>
    </Panel>
  );
}

function Places() {
  const source = useSource();
  const f = new Fmt(usePrefs().units);
  const { data: fences } = useLoad((s) => s.geofences(), []);
  const [editing, setEditing] = useState<Geofence | null>(null);
  return (
    <Panel flush title="Places" aside={!editing && <button className="tl-btn tl-btn--ghost tl-cut" type="button" onClick={() => setEditing(newPlace())}>Add place</button>}>
      <div style={{ padding: "0 var(--space-4) var(--space-3)" }} className="caption">
        Named places label drives and price charging. A place's electricity price turns kWh into cost.
      </div>
      {editing ? (
        <PlaceEditor place={editing} onCancel={() => setEditing(null)}
          onSave={async (g) => { await source.saveGeofence(g); setEditing(null); }}
          onDelete={editing.id != null ? async () => { await source.deleteGeofence(editing.id!); setEditing(null); } : undefined} />
      ) : !fences?.length ? (
        <Empty glyph="pin" title="No places yet">Add Home to name drives and price home charging.</Empty>
      ) : (
        <div className="rows">
          {fences.map((g) => (
            <button key={g.id} type="button" className="row" onClick={() => setEditing(g)}>
              <span className="row__main">
                <span className="row__title">{g.name}</span>
                <span className="row__sub">{g.tariff ? priceLine(g.tariff, f) : "No price set"} · {Math.round(g.radiusM)} m radius</span>
              </span>
            </button>
          ))}
        </div>
      )}
    </Panel>
  );
}

const newPlace = (): Geofence => ({ name: "", latitude: 0, longitude: 0, radiusM: 50, tariff: null });

function priceLine(t: Tariff, f: Fmt) {
  const unit = t.basis === "perMinute" ? "min" : "kWh";
  return `${f.money(t.pricePerUnit, t.currencyCode)} per ${unit}${t.windows.length ? " + time-of-use" : ""}`;
}

function PlaceEditor({ place, onSave, onCancel, onDelete }: {
  place: Geofence; onSave: (g: Geofence) => Promise<void>; onCancel: () => void; onDelete?: () => Promise<void>;
}) {
  const [name, setName] = useState(place.name);
  const [lat, setLat] = useState(place.latitude ? String(place.latitude) : "");
  const [lon, setLon] = useState(place.longitude ? String(place.longitude) : "");
  const [radius, setRadius] = useState(String(place.radiusM));
  const [price, setPrice] = useState(place.tariff ? String(place.tariff.pricePerUnit) : "");
  const [currency, setCurrency] = useState(place.tariff?.currencyCode ?? "USD");
  const [basis, setBasis] = useState<Tariff["basis"]>(place.tariff?.basis ?? "energyUsed");
  const offPeak = place.tariff?.windows[0];
  const [opStart, setOpStart] = useState(offPeak ? toHHMM(offPeak.startMinute) : "");
  const [opEnd, setOpEnd] = useState(offPeak ? toHHMM(offPeak.endMinute) : "");
  const [opPrice, setOpPrice] = useState(offPeak ? String(offPeak.pricePerUnit) : "");
  const [error, setError] = useState<string | null>(null);

  const useHere = () => navigator.geolocation?.getCurrentPosition(
    (p) => { setLat(p.coords.latitude.toFixed(6)); setLon(p.coords.longitude.toFixed(6)); },
    () => setError("Couldn't read this device's location. Enter the coordinates instead."),
  );

  const save = async () => {
    const la = Number(lat), lo = Number(lon), r = Number(radius), p = price.trim() === "" ? null : Number(price);
    if (!name.trim()) return setError("Give the place a name.");
    if (!isFinite(la) || !isFinite(lo) || Math.abs(la) > 90 || Math.abs(lo) > 180 || (la === 0 && lo === 0)) return setError("Enter the place's latitude and longitude.");
    if (!isFinite(r) || r < 10 || r > 5000) return setError("Radius must be between 10 and 5,000 m.");
    if (p != null && (!isFinite(p) || p < 0)) return setError("Price must be a positive number.");
    const windows = opStart && opEnd && opPrice !== "" ? [{ startMinute: fromHHMM(opStart), endMinute: fromHHMM(opEnd), pricePerUnit: Number(opPrice) }] : [];
    const tariff: Tariff | null = p == null ? null : { basis, pricePerUnit: p, sessionFee: place.tariff?.sessionFee ?? 0, windows, currencyCode: currency.trim().toUpperCase() || "USD" };
    await onSave({ ...place, name: name.trim(), latitude: la, longitude: lo, radiusM: r, tariff });
  };

  return (
    <form className="stack" style={{ padding: "var(--space-2) var(--space-4) var(--space-4)" }} onSubmit={(e) => { e.preventDefault(); void save(); }}>
      <Field label="Name"><input value={name} onChange={(e) => setName(e.target.value)} placeholder="Home" autoFocus /></Field>
      <div className="tiles">
        <Field label="Latitude"><input inputMode="decimal" value={lat} onChange={(e) => setLat(e.target.value)} placeholder="37.3947" /></Field>
        <Field label="Longitude"><input inputMode="decimal" value={lon} onChange={(e) => setLon(e.target.value)} placeholder="-122.0790" /></Field>
      </div>
      <div style={{ display: "flex", gap: "var(--space-3)", alignItems: "flex-end", flexWrap: "wrap" }}>
        <Field label="Radius (m)"><input inputMode="numeric" value={radius} onChange={(e) => setRadius(e.target.value)} /></Field>
        <Button variant="ghost" onClick={useHere}>Use this device's location</Button>
      </div>
      <span className="tl-label" style={{ paddingTop: "var(--space-2)" }}>Electricity price</span>
      <div className="tiles">
        <Field label="Price per unit"><input inputMode="decimal" value={price} onChange={(e) => setPrice(e.target.value)} placeholder="0.32" /></Field>
        <Field label="Currency"><input value={currency} onChange={(e) => setCurrency(e.target.value)} maxLength={3} /></Field>
      </div>
      <Segmented<Tariff["basis"]> label="Billed on" options={["energyUsed", "energyAdded", "perMinute"]} value={basis} onChange={setBasis}
        format={(b) => ({ energyUsed: "From the wall", energyAdded: "Into the battery", perMinute: "Per minute" })[b]} />
      <span className="tl-label" style={{ paddingTop: "var(--space-2)" }}>Off-peak window (optional)</span>
      <div className="tiles" style={{ gridTemplateColumns: "repeat(3, minmax(0, 1fr))" }}>
        <Field label="From"><input type="time" value={opStart} onChange={(e) => setOpStart(e.target.value)} /></Field>
        <Field label="To"><input type="time" value={opEnd} onChange={(e) => setOpEnd(e.target.value)} /></Field>
        <Field label="Price"><input inputMode="decimal" value={opPrice} onChange={(e) => setOpPrice(e.target.value)} placeholder="0.12" /></Field>
      </div>
      {error && <Notice tone="taillight">{error}</Notice>}
      <div style={{ display: "flex", gap: "var(--space-3)", flexWrap: "wrap" }}>
        <Button type="submit">Save place</Button>
        <Button variant="secondary" onClick={onCancel}>Cancel</Button>
        {onDelete && <Button variant="danger" onClick={() => void onDelete()}>Delete place</Button>}
      </div>
    </form>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="field">
      <span className="tl-label">{label}</span>
      <span className="input tl-cut">{children}</span>
    </label>
  );
}

const toHHMM = (m: number) => `${String(Math.floor(m / 60) % 24).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
const fromHHMM = (s: string) => { const [h, m] = s.split(":").map(Number); return (h || 0) * 60 + (m || 0); };
