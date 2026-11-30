// The frame around every screen: the sidebar from the iPad artboard on wide screens, the flat steel
// tab bar from the iPhone artboards on narrow ones.

import { useEffect } from "react";
import { NavLink, Outlet, useLocation } from "react-router";
import { setPrefs, usePrefs } from "../data/prefs";
import { useLoad, type CarState } from "../data/source";
import { Glyph, LogoMark, type NavGlyph } from "./Glyph";

const SECTIONS: { to: string; label: string; glyph: NavGlyph; end?: boolean }[] = [
  { to: "/", label: "Car", glyph: "car", end: true },
  { to: "/drives", label: "Drives", glyph: "drives" },
  { to: "/charging", label: "Charging", glyph: "charging" },
  { to: "/insights", label: "Insights", glyph: "insights" },
  { to: "/settings", label: "Settings", glyph: "settings" },
];

export const stateColor: Record<CarState, string> = {
  driving: "var(--ion)", charging: "var(--charge)", updating: "var(--amber)", asleep: "var(--sleep)", suspended: "var(--sleep)",
  offline: "var(--edge-strong)", online: "var(--steel)",
};

export function Shell({ demo }: { demo: boolean }) {
  const { pathname } = useLocation();
  useEffect(() => { window.scrollTo(0, 0); }, [pathname]); // each screen opens at its top
  return (
    <div className="app">
      <aside className="sidebar" aria-label="TeslaLink">
        <NavLink to="/" className="brand" aria-label="TeslaLink home"><LogoMark /><span className="brand__name">TeslaLink</span></NavLink>
        <nav className="nav" aria-label="Sections">
          {SECTIONS.map((s) => (
            <NavLink key={s.to} to={s.to} end={s.end} className={({ isActive }) => `nav__link tl-cut${isActive ? " active" : ""}`}>
              <Glyph name={s.glyph} nav size={20} />{s.label}
            </NavLink>
          ))}
        </nav>
        <VehicleList />
        {demo && <div className="sidebar__foot"><span className="tl-label">Demo mode</span><span className="caption">A simulated car with generated history.</span></div>}
      </aside>
      <main className="main"><Outlet /></main>
      <nav className="tabbar" aria-label="Sections">
        {SECTIONS.map((s) => (
          <NavLink key={s.to} to={s.to} end={s.end} className={({ isActive }) => (isActive ? "active" : "")}>
            <Glyph name={s.glyph} nav size={22} />{s.label}
          </NavLink>
        ))}
      </nav>
    </div>
  );
}

function VehicleList() {
  const prefs = usePrefs();
  const { data } = useLoad(async (s) => {
    const vehicles = await s.vehicles();
    const statuses = await Promise.all(vehicles.map((v) => s.status(v.vin)));
    return vehicles.map((v, i) => ({ vehicle: v, status: statuses[i] }));
  }, []);
  if (!data || data.length === 0) return null;
  const selected = prefs.vin ?? data[0].vehicle.vin;
  return (
    <div className="vehicles">
      <span className="tl-label">Vehicles</span>
      {data.map(({ vehicle, status }) => {
        const live = status.state === "driving" || status.state === "charging";
        return (
          <button key={vehicle.vin} type="button" className={`nav__link vehicle-link tl-cut${vehicle.vin === selected ? " active" : ""}`}
            style={{ border: 0, background: vehicle.vin === selected ? undefined : "transparent", cursor: "pointer", width: "100%" }}
            onClick={() => setPrefs({ vin: vehicle.vin })} aria-pressed={vehicle.vin === selected}>
            {vehicle.displayName}
            <span className={`status-dot${live ? " is-live" : ""}`} style={{ ["--dot" as string]: stateColor[status.state] }} title={status.state} />
          </button>
        );
      })}
    </div>
  );
}

/** The selected car's VIN: the saved choice if it still exists, else the first car. */
export function useSelectedVin(): { vin: string | null; loading: boolean } {
  const prefs = usePrefs();
  const { data, loading } = useLoad((s) => s.vehicles(), []);
  if (!data) return { vin: null, loading };
  const vin = data.find((v) => v.vin === prefs.vin)?.vin ?? data[0]?.vin ?? null;
  return { vin, loading: false };
}
