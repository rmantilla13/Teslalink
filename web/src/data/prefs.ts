// Per-browser display preferences: unit system and theme. (Logging settings live on the server.)

import { useSyncExternalStore } from "react";
import type { UnitSystem } from "../ui/format";

export type ThemePref = "system" | "dark" | "light";
export interface Prefs { units: UnitSystem; theme: ThemePref; vin: string | null }

const KEY = "teslalink.prefs.v1";
const listeners = new Set<() => void>();

function defaultUnits(): UnitSystem {
  const region = (() => { try { return new Intl.Locale(navigator.language).maximize().region; } catch { return undefined; } })();
  return region === "US" || region === "GB" || region === "LR" || region === "MM" ? "imperial" : "metric";
}

function read(): Prefs {
  const fallback: Prefs = { units: defaultUnits(), theme: "system", vin: null };
  try {
    const raw = localStorage.getItem(KEY);
    return raw ? { ...fallback, ...(JSON.parse(raw) as Partial<Prefs>) } : fallback;
  } catch {
    return fallback;
  }
}

let current: Prefs = typeof window === "undefined" ? { units: "metric", theme: "system", vin: null } : read();

export function setPrefs(patch: Partial<Prefs>) {
  current = { ...current, ...patch };
  try { localStorage.setItem(KEY, JSON.stringify(current)); } catch { /* private mode: keep in memory */ }
  applyTheme(current.theme);
  listeners.forEach((l) => l());
}

export function usePrefs(): Prefs {
  return useSyncExternalStore((l) => { listeners.add(l); return () => listeners.delete(l); }, () => current, () => current);
}

export function applyTheme(theme: ThemePref) {
  const root = document.documentElement;
  if (theme === "system") root.removeAttribute("data-theme");
  else root.setAttribute("data-theme", theme);
}
