// Square-capped line glyphs from the design system. They stand in for the SF Symbols the iOS
// app uses (SF Symbols are licensed for Apple platforms only).

export type StateGlyph = "driving" | "charging" | "online" | "asleep" | "suspended" | "offline" | "updating" | "alert";
export type NavGlyph = "car" | "drives" | "charging" | "insights" | "settings";
export type MiscGlyph = "pin" | "chevron-left" | "chevron-right" | "plus" | "link" | "lock" | "unlock" | "info" | "route" | "clock" | "sun" | "moon";

const STATE: Record<StateGlyph, string> = {
  driving: "M3 15l5-9h8l5 9M6 15h12M7 18a1.5 1.5 0 1 0 0-.01M17 18a1.5 1.5 0 1 0 0-.01",
  charging: "M13 2L5 13h6l-1 9 8-11h-6z",
  asleep: "M15 3a8 8 0 1 0 6 12A7 7 0 0 1 15 3z",
  suspended: "M15 3a8 8 0 1 0 6 12A7 7 0 0 1 15 3z",
  online: "M2 9l10-6 10 6M5 11v9h14v-9",
  offline: "M3 3l18 18M8 16a6 6 0 0 1 8 0M5 12a10 10 0 0 1 4-2.5M15 9.5A10 10 0 0 1 19 12",
  updating: "M12 3v12M7 10l5 5 5-5M4 20h16",
  alert: "M12 3l10 18H2zM12 10v5M12 18v.01",
};

const NAV: Record<NavGlyph, string> = {
  car: "M3 16l3-6h12l3 6v3H3zM7 19v2M17 19v2",
  drives: "M8 3L4 21M16 3l4 18M12 4v3M12 10v4M12 17v3",
  charging: "M13 2L5 13h6l-1 9 8-11h-6z",
  insights: "M3 20h18M5 16l5-6 4 3 6-8",
  settings: "M4 7h10M18 7h2M4 17h2M10 17h10M14 4v6M6 14v6",
};

const MISC: Record<MiscGlyph, string> = {
  pin: "M12 21s-7-6.5-7-12a7 7 0 0 1 14 0c0 5.5-7 12-7 12zM12 11.5a2.5 2.5 0 1 0 0-.01",
  "chevron-left": "M15 4l-8 8 8 8",
  "chevron-right": "M9 4l8 8-8 8",
  plus: "M12 4v16M4 12h16",
  link: "M10 14l4-4M7 17a3.5 3.5 0 0 1 0-5l2.5-2.5M17 7a3.5 3.5 0 0 1 0 5l-2.5 2.5",
  lock: "M5 11h14v10H5zM8 11V8a4 4 0 0 1 8 0v3",
  unlock: "M5 11h14v10H5zM8 11V8a4 4 0 0 1 7.5-2",
  info: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 11v6M12 7.5v.01",
  route: "M6 19a2 2 0 1 0 0-.01M18 5a2 2 0 1 0 0-.01M8 19h7a3 3 0 0 0 0-6H9a3 3 0 0 1 0-6h7",
  clock: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 7v5l3 3",
  sun: "M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM12 2v3M12 19v3M2 12h3M19 12h3M5 5l2 2M17 17l2 2M5 19l2-2M17 7l2-2",
  moon: "M15 3a8 8 0 1 0 6 12A7 7 0 0 1 15 3z",
};

const FILLED = new Set(["charging", "asleep", "suspended"]);

export function Glyph({ name, size = 16, nav = false, className }: { name: StateGlyph | NavGlyph | MiscGlyph; size?: number; nav?: boolean; className?: string }) {
  const d = nav ? NAV[name as NavGlyph] : (STATE[name as StateGlyph] ?? MISC[name as MiscGlyph] ?? NAV[name as NavGlyph]);
  const filled = !nav && FILLED.has(name);
  return (
    <svg className={className} width={size} height={size} viewBox="0 0 24 24" aria-hidden="true"
      fill={filled ? "currentColor" : "none"} stroke={filled ? "none" : "currentColor"}
      strokeWidth={nav ? 1.8 : 2} strokeLinejoin="miter" strokeLinecap="square">
      <path d={d} />
    </svg>
  );
}

/** The steel wedge over a light bar. */
export function LogoMark({ width = 42 }: { width?: number }) {
  return (
    <svg width={width} height={(width * 64) / 96} viewBox="0 0 96 64" aria-hidden="true">
      <polygon points="4,44 4,37 58,17 92,29 92,44" fill="var(--steel)" />
      <polygon points="58,17 92,29 92,44 70,44" fill="#5b646c" />
      <rect x="4" y="50" width="88" height="3" fill="var(--lightbar)" />
    </svg>
  );
}
