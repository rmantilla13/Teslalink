// Port of Domain/Tariff.swift's pricing. Time-of-use windows are in the owner's local time; the
// server runs in UTC, so callers pass the owner's IANA time zone.

import type { Millis, Tariff, TariffWindow } from "./models.js";

const formatters = new Map<string, Intl.DateTimeFormat>();

/** Minutes after local midnight at `at` in `timeZone` (default: the runtime's zone). */
export function minuteOfDay(at: Millis, timeZone?: string): number {
  const key = timeZone ?? "";
  let f = formatters.get(key);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", ...(timeZone ? { timeZone } : {}) });
    formatters.set(key, f);
  }
  const parts = f.formatToParts(at);
  const h = Number(parts.find((p) => p.type === "hour")?.value ?? 0);
  const m = Number(parts.find((p) => p.type === "minute")?.value ?? 0);
  return (h % 24) * 60 + m;
}

export function windowContains(w: TariffWindow, minute: number): boolean {
  return w.startMinute <= w.endMinute ? minute >= w.startMinute && minute < w.endMinute : minute >= w.startMinute || minute < w.endMinute;
}

/** The price per unit at a moment: the first time-of-use window that covers it, else the base. */
export function tariffPrice(t: Tariff, at: Millis, timeZone?: string): number {
  const m = minuteOfDay(at, timeZone);
  return t.windows.find((w) => windowContains(w, m))?.pricePerUnit ?? t.pricePerUnit;
}
