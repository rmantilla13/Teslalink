// Display formatting, ported from the iOS app's Fmt (App/Services/Formatting.swift). Stored values
// are metric; these convert to the user's unit system. Missing data is an en dash, never 0.

export type UnitSystem = "metric" | "imperial";

const KM_PER_MILE = 1.609344;
export const DASH = "–";

const num = (v: number, digits: number) =>
  v.toLocaleString(undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits });

export class Fmt {
  constructor(readonly units: UnitSystem) {}

  get distanceUnit() { return this.units === "metric" ? "km" : "mi"; }
  get speedUnit() { return this.units === "metric" ? "km/h" : "mph"; }
  get efficiencyUnit() { return this.units === "metric" ? "Wh/km" : "Wh/mi"; }
  get temperatureUnit() { return this.units === "metric" ? "°C" : "°F"; }
  get elevationUnit() { return this.units === "metric" ? "m" : "ft"; }

  // Values in the display unit, for charts and readouts that set their own unit label.
  km(v: number) { return this.units === "metric" ? v : v / KM_PER_MILE; }
  meters(m: number) { return this.units === "metric" ? m : m * 3.28084; }
  celsius(c: number) { return this.units === "metric" ? c : (c * 9) / 5 + 32; }
  whPerKm(v: number) { return this.units === "metric" ? v : v * KM_PER_MILE; }

  /** A number without its unit, for readouts: "25.9". */
  distanceValue(v: number | null | undefined, digits = 1) { return v == null ? DASH : num(this.km(v), digits); }
  distance(v: number | null | undefined, digits = 1) { return v == null ? DASH : `${num(this.km(v), digits)} ${this.distanceUnit}`; }
  speed(v: number | null | undefined) { return v == null ? DASH : `${Math.round(this.km(v))} ${this.speedUnit}`; }
  efficiencyValue(v: number | null | undefined) { return v == null ? DASH : `${Math.round(this.whPerKm(v))}`; }
  efficiency(v: number | null | undefined) { return v == null ? DASH : `${Math.round(this.whPerKm(v))} ${this.efficiencyUnit}`; }
  temperature(c: number | null | undefined) {
    if (c == null) return DASH;
    return this.units === "metric" ? `${Math.round(c)}°C` : `${Math.round((c * 9) / 5 + 32)}°F`;
  }
  /** "21°", for tight readouts. */
  degrees(c: number | null | undefined) { return c == null ? DASH : `${Math.round(this.celsius(c))}°`; }
  elevation(m: number | null | undefined) { return m == null ? DASH : `${Math.round(this.meters(m))} ${this.elevationUnit}`; }
  energyValue(kwh: number | null | undefined) { return kwh == null ? DASH : num(kwh, kwh < 10 ? 2 : 1); }
  energy(kwh: number | null | undefined) { return kwh == null ? DASH : `${num(kwh, kwh < 10 ? 2 : 1)} kWh`; }
  power(kw: number | null | undefined) { return kw == null ? DASH : `${Math.round(kw)} kW`; }
  pressure(bar: number | null | undefined) {
    if (bar == null) return DASH;
    return this.units === "metric" ? `${num(bar, 1)} bar` : `${Math.round(bar * 14.5038)} psi`;
  }
  money(v: number | null | undefined, currency = "USD") {
    return v == null ? DASH : v.toLocaleString(undefined, { style: "currency", currency });
  }
}

/** "1 h 05 min", "34 min". */
export function duration(minutes: number | null | undefined): string {
  if (minutes == null) return DASH;
  const total = Math.round(minutes);
  const h = Math.floor(total / 60), m = total % 60;
  return h > 0 ? `${h} h ${String(m).padStart(2, "0")} min` : `${m} min`;
}

const dayMs = 86_400_000;
const startOfDay = (t: number) => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };

/** "Today", "Yesterday", "Mon", or "Saturday, Nov 7" for section headers. */
export function dayLabel(t: number, now = Date.now(), long = false): string {
  const diff = Math.round((startOfDay(now) - startOfDay(t)) / dayMs);
  if (diff === 0) return "Today";
  if (diff === 1) return "Yesterday";
  const d = new Date(t);
  if (!long && diff < 7) return d.toLocaleDateString(undefined, { weekday: "short" });
  return d.toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric", ...(d.getFullYear() !== new Date(now).getFullYear() ? { year: "numeric" } : {}) });
}

export const time = (t: number) => new Date(t).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
export const dateTime = (t: number) => new Date(t).toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

/** "Updated 2 min ago". */
/** How long until t, rounded for a glance: "now", "in 12 min", "in 2 h". */
export function inAbout(t: number, now = Date.now()): string {
  const s = Math.round((t - now) / 1000);
  if (s <= 30) return "now";
  const m = Math.round(s / 60);
  if (m < 60) return `in ${Math.max(1, m)} min`;
  return `in ${Math.round(m / 60)} h`;
}

/** A heading in degrees as a compass point. */
export const compass = (deg: number) => ["N", "NE", "E", "SE", "S", "SW", "W", "NW"][Math.round((((deg % 360) + 360) % 360) / 45) % 8];

export function updatedAgo(t: number | null | undefined, now = Date.now()): string {
  if (t == null) return "Not updated yet";
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 45) return "Updated just now";
  const m = Math.round(s / 60);
  if (m < 60) return `Updated ${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `Updated ${h} h ago`;
  return `Updated ${dayLabel(t, now).toLowerCase()}`;
}

/** Efficiency colour: charge when at or under typical, amber when noticeably above. */
export function efficiencyTone(whPerKm: number | null | undefined, typical: number | null | undefined): "charge" | "amber" | undefined {
  if (whPerKm == null || typical == null) return undefined;
  return whPerKm <= typical * 1.05 ? "charge" : whPerKm > typical * 1.12 ? "amber" : undefined;
}
