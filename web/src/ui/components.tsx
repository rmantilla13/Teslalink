// The design system's components (project/components in the TeslaLink design system artifact),
// typed for the app. Class names match components.css.

import { useState, type ButtonHTMLAttributes, type CSSProperties, type ReactNode } from "react";
import { Link } from "react-router";
import { Glyph, type StateGlyph } from "./Glyph";

const cx = (...c: (string | false | null | undefined)[]) => c.filter(Boolean).join(" ");

export type Tone = "ion" | "charge" | "taillight" | "amber" | "sleep";
export type VehicleState = StateGlyph;

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  /** primary = ion fill (once per view), secondary = steel outline, ghost = text only. */
  variant?: "primary" | "secondary" | "ghost" | "danger";
  icon?: StateGlyph;
  children: ReactNode;
}

export function Button({ variant = "primary", icon, children, className, ...rest }: ButtonProps) {
  const inner = <>{icon && <Glyph name={icon} />}<span>{children}</span></>;
  return (
    <button type="button" {...rest} className={cx("tl-btn", "tl-cut", `tl-btn--${variant}`, className)}>
      {variant === "secondary" ? <span className="tl-cut">{inner}</span> : inner}
    </button>
  );
}

/** A link styled as a button. */
export function ButtonLink({ to, variant = "primary", children }: { to: string; variant?: "primary" | "secondary" | "ghost"; children: ReactNode }) {
  return (
    <Link to={to} className={cx("tl-btn", "tl-cut", `tl-btn--${variant}`)}>
      {variant === "secondary" ? <span className="tl-cut">{children}</span> : children}
    </Link>
  );
}

export interface PanelProps {
  /** Uppercase label in the header. */
  title?: string;
  glyph?: StateGlyph;
  /** Element at the right of the header (a chip, a link, a unit). */
  aside?: ReactNode;
  /** Larger cut and brushed-steel face. One per screen. */
  hero?: boolean;
  /** The light line on the top edge. Default true. */
  lightbar?: boolean;
  /** No padding inside: for row groups and maps that run to the edges. */
  flush?: boolean;
  className?: string;
  style?: CSSProperties;
  children?: ReactNode;
}

export function Panel({ title, glyph, aside, hero, lightbar = true, flush, className, style, children }: PanelProps) {
  return (
    <section className={cx("tl-panel", "tl-cut", hero && "tl-panel--hero", flush && "tl-panel--flush", className)} style={style}>
      <div className="tl-panel__face tl-cut">
        {lightbar && <div className="tl-panel__bar" aria-hidden="true" />}
        {(title || aside) && (
          <header className="tl-panel__head">
            {glyph && <Glyph name={glyph} size={14} />}
            <span className="tl-label">{title}</span>
            {aside && <span className="tl-panel__aside">{aside}</span>}
          </header>
        )}
        {children}
      </div>
    </section>
  );
}

export function Readout({ label, value, unit, tone }: { label: string; value: ReactNode; unit?: string; tone?: Tone }) {
  return (
    <div className="tl-readout">
      <span className="tl-label">{label}</span>
      <span className={cx("tl-readout__value", tone && `tl-tone-${tone}`)}>
        {value}
        {unit && <span className="tl-readout__unit">{unit}</span>}
      </span>
    </div>
  );
}

export function StatTile({ label, value, unit, tone, note }: { label: string; value: ReactNode; unit?: string; tone?: Tone; note?: string }) {
  return (
    <div className="tl-stat tl-cut">
      <div className="tl-stat__face tl-cut">
        <span className="tl-label">{label}</span>
        <span className={cx("tl-stat__value", tone && `tl-tone-${tone}`)}>
          {value}
          {unit && <span className="tl-readout__unit">{unit}</span>}
        </span>
        {note && <span className="tl-stat__note">{note}</span>}
      </div>
    </div>
  );
}

const STATE_LABEL: Record<VehicleState, string> = {
  driving: "Driving", charging: "Charging", online: "Online", asleep: "Asleep", suspended: "Letting car sleep",
  offline: "Offline", updating: "Updating", alert: "Attention",
};

export function StateChip({ state, label, detail }: { state: VehicleState; label?: string; detail?: string }) {
  return (
    <span className={cx("tl-chip", "tl-cut", `tl-chip--${state}`)} role="status">
      <Glyph name={state} />
      <span>{label ?? STATE_LABEL[state]}</span>
      {detail && <span className="tl-chip__detail">{detail}</span>}
    </span>
  );
}

export function BatteryBar({ level, limit, charging, segments = 20, aside }: {
  level: number; limit?: number | null; charging?: boolean; segments?: number; aside?: ReactNode;
}) {
  const lv = Math.max(0, Math.min(100, Math.round(level)));
  const on = Math.round((lv / 100) * segments);
  return (
    <div className="tl-battery" role="meter" aria-valuenow={lv} aria-valuemin={0} aria-valuemax={100} aria-label="Battery">
      <div className="tl-battery__top">
        <span className="tl-battery__soc">{lv}<small>%</small></span>
        {aside}
      </div>
      <div className="tl-battery__track" style={{ gridTemplateColumns: `repeat(${segments}, 1fr)` }}>
        {Array.from({ length: segments }, (_, i) => (
          <div key={i} className={cx("tl-battery__seg",
            i < on && (charging ? "is-charge" : lv <= 20 ? "is-low" : "is-on"),
            charging && i === on && "is-live")} />
        ))}
        {limit != null && <div className="tl-battery__limit" style={{ left: `calc(${limit}% - 1px)` }} title={`Charge limit ${limit}%`} />}
      </div>
    </div>
  );
}

export function Segmented<T extends string>({ options, value, onChange, label, format }: {
  options: readonly T[]; value?: T; onChange?: (v: T) => void; label?: string; format?: (v: T) => string;
}) {
  const [own, setOwn] = useState<T>(value ?? options[0]);
  const current = value ?? own;
  return (
    <div className="tl-seg tl-cut" role="group" aria-label={label}>
      {options.map((o) => (
        <button key={o} type="button" aria-pressed={o === current} onClick={() => { setOwn(o); onChange?.(o); }}>
          {format ? format(o) : o}
        </button>
      ))}
    </div>
  );
}

export function Notice({ tone = "amber", children }: { tone?: Tone | "ion"; children: ReactNode }) {
  return (
    <div className="notice tl-cut" style={{ ["--notice" as string]: `var(--${tone})` }}>
      <Glyph name={tone === "taillight" ? "alert" : "info"} />
      <div>{children}</div>
    </div>
  );
}

export function Empty({ glyph = "info", title, children }: { glyph?: Parameters<typeof Glyph>[0]["name"]; title: string; children?: ReactNode }) {
  return (
    <div className="empty">
      <Glyph name={glyph} size={28} />
      <strong style={{ color: "var(--ink)" }}>{title}</strong>
      {children && <span className="caption">{children}</span>}
    </div>
  );
}

/** Screen title block: an uppercase label over the display title, with status on the right. */
export function PageHead({ label, title, aside, back }: { label?: ReactNode; title: ReactNode; aside?: ReactNode; back?: { to: string; label: string } }) {
  return (
    <header className="page-head">
      <div className="page-head__titles">
        {back && <Link className="back-link" to={back.to}><Glyph name="chevron-left" size={14} />{back.label}</Link>}
        {label && <span className="tl-label">{label}</span>}
        <h1 className="page-head__title">{title}</h1>
      </div>
      {aside && <div className="page-head__aside">{aside}</div>}
    </header>
  );
}
