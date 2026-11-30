// Line icons from Lucide (lucide.dev, ISC licence), drawn with the design system's square caps
// and mitred joins. They stand in for the SF Symbols the iOS app uses (SF Symbols are licensed for
// Apple platforms only).

import {
  Car, ChartLine, ChevronLeft, ChevronRight, Clock, Download, Info, Link, Lock, LockOpen, MapPin, Moon,
  Navigation, Plus, Power, RefreshCw, Route, Settings, Sun, TriangleAlert, Wifi, WifiOff, Zap, type LucideIcon,
} from "lucide-react";

export type StateGlyph = "driving" | "charging" | "online" | "asleep" | "suspended" | "offline" | "updating" | "alert";
export type NavGlyph = "car" | "drives" | "charging" | "insights" | "settings";
export type MiscGlyph = "pin" | "chevron-left" | "chevron-right" | "plus" | "link" | "lock" | "unlock" | "info" | "route" | "clock" | "sun" | "moon" | "power" | "refresh";
export type GlyphName = StateGlyph | NavGlyph | MiscGlyph;

const ICONS: Record<GlyphName, LucideIcon> = {
  // What the car is doing
  driving: Navigation,
  charging: Zap,
  online: Wifi,
  asleep: Moon,
  suspended: Moon,
  offline: WifiOff,
  updating: Download,
  alert: TriangleAlert,
  // Sections
  car: Car,
  drives: Route,
  insights: ChartLine,
  settings: Settings,
  // Everything else
  pin: MapPin,
  "chevron-left": ChevronLeft,
  "chevron-right": ChevronRight,
  plus: Plus,
  link: Link,
  lock: Lock,
  unlock: LockOpen,
  info: Info,
  route: Route,
  clock: Clock,
  sun: Sun,
  moon: Moon,
  power: Power,
  refresh: RefreshCw,
};

export function Glyph({ name, size = 16, nav = false, className }: { name: GlyphName; size?: number; nav?: boolean; className?: string }) {
  const Icon = ICONS[name];
  return <Icon className={className} size={size} strokeWidth={nav ? 1.8 : 2} strokeLinecap="square" strokeLinejoin="miter" aria-hidden="true" />;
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
