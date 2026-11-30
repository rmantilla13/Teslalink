// Charts drawn like instruments, after the design system's Chart style artboard: flat steel, thin
// lines, light only on what's live, current or extreme. Units live in the panel header, not here.

import { useEffect, useId, useRef, useState, type ReactNode } from "react";

/** Width of an element, kept current with a ResizeObserver. */
export function useWidth<T extends HTMLElement>(): [React.RefObject<T | null>, number] {
  const ref = useRef<T | null>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    setWidth(el.clientWidth);
    const ro = new ResizeObserver(([e]) => setWidth(Math.round(e.contentRect.width)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, width];
}

/** Round tick values covering [min, max]: 1, 2, 2.5 or 5 times a power of ten. */
export function niceTicks(min: number, max: number, count = 3): number[] {
  if (!isFinite(min) || !isFinite(max)) return [];
  if (min === max) { max = min + 1; }
  const span = max - min;
  const raw = span / Math.max(1, count - 1);
  const pow = Math.pow(10, Math.floor(Math.log10(raw)));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * pow).find((s) => s >= raw) ?? raw;
  const start = Math.floor(min / step) * step;
  const ticks: number[] = [];
  for (let v = start; v <= max + step * 0.001; v += step) ticks.push(Number(v.toFixed(10)));
  if (ticks[ticks.length - 1] < max) ticks.push(ticks[ticks.length - 1] + step);
  return ticks;
}

const fmtTick = (v: number) => (Math.abs(v) >= 100 || Number.isInteger(v) ? String(Math.round(v)) : v.toFixed(1));

export interface Point { x: number; y: number }
export interface Series {
  points: Point[];
  /** A CSS color, usually a token: var(--ion), var(--charge), var(--steel). */
  color: string;
  /** Area fill under the line. One filled series per chart. */
  fill?: boolean;
  /** Dashed, for forecasts and comparisons. */
  dashed?: boolean;
  /** Glowing copy under the line. Default true for the first series. */
  glow?: boolean;
}

export interface LineChartProps {
  series: Series[];
  height?: number;
  yMin?: number;
  yMax?: number;
  /** Labels for the x axis: [x, label] pairs. */
  xTicks?: [number, string][];
  /** Highlight the maximum of the first series with a lightbar dot and its value. */
  markMax?: boolean;
  /** Dot and halo at the last point of the first series: the live end. */
  liveEnd?: boolean;
  /** Time windows (off-peak, a stop): ion at 6% with dashed edges. */
  bands?: { from: number; to: number; label?: string }[];
  /** Limits and targets: dashed, labelled at the right end. */
  rules?: { y: number; label?: string; color?: string }[];
  formatY?: (v: number) => string;
  label: string;
}

export function LineChart({ series, height = 180, yMin, yMax, xTicks, markMax, liveEnd, bands, rules, formatY = fmtTick, label }: LineChartProps) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const uid = useId().replace(/:/g, "");
  const all = series.flatMap((s) => s.points).filter((p) => isFinite(p.y));
  if (all.length === 0) return <div ref={ref} className="caption">No data yet.</div>;

  const xs = all.map((p) => p.x), ys = all.map((p) => p.y);
  const x0 = Math.min(...xs), x1 = Math.max(...xs);
  const lo = yMin ?? Math.min(0, ...ys), hi = yMax ?? Math.max(...ys, ...(rules ?? []).map((r) => r.y));
  const ticks = niceTicks(lo, hi, 3);
  const t0 = ticks[0], t1 = ticks[ticks.length - 1];
  const left = 34, right = 8, top = 14, bottom = xTicks ? 22 : 6;
  const w = Math.max(width, 120), plotW = w - left - right, plotH = height - top - bottom;
  const sx = (x: number) => left + (x1 === x0 ? plotW / 2 : ((x - x0) / (x1 - x0)) * plotW);
  const sy = (y: number) => top + plotH - ((y - t0) / (t1 - t0 || 1)) * plotH;
  const path = (pts: Point[]) => pts.filter((p) => isFinite(p.y)).map((p, i) => `${i ? "L" : "M"}${sx(p.x).toFixed(1)},${sy(p.y).toFixed(1)}`).join(" ");

  const first = series[0]?.points.filter((p) => isFinite(p.y)) ?? [];
  const maxPt = markMax && first.length ? first.reduce((a, b) => (b.y > a.y ? b : a)) : null;
  const endPt = liveEnd && first.length ? first[first.length - 1] : null;

  return (
    <div ref={ref}>
      {width > 0 && (
        <svg className="chart" width={w} height={height} role="img" aria-label={label}>
          <defs>
            {series.map((s, i) => s.fill && (
              <linearGradient key={i} id={`${uid}-fill-${i}`} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0" stopColor={s.color} stopOpacity="0.32" /><stop offset="1" stopColor={s.color} stopOpacity="0" />
              </linearGradient>
            ))}
            <filter id={`${uid}-glow`} x="-10%" y="-40%" width="120%" height="180%"><feGaussianBlur stdDeviation="3" /></filter>
          </defs>
          {bands?.map((b, i) => {
            const bx0 = sx(Math.max(b.from, x0)), bx1 = sx(Math.min(b.to, x1));
            if (bx1 <= bx0) return null;
            return (
              <g key={i}>
                <rect x={bx0} y={top} width={bx1 - bx0} height={plotH} fill="var(--ion)" opacity="0.06" />
                <line x1={bx0} y1={top} x2={bx0} y2={top + plotH} stroke="var(--ion)" strokeDasharray="2 4" opacity="0.6" />
                <line x1={bx1} y1={top} x2={bx1} y2={top + plotH} stroke="var(--ion)" strokeDasharray="2 4" opacity="0.6" />
                {b.label && <text className="axis" x={(bx0 + bx1) / 2} y={top + 10} textAnchor="middle" style={{ fill: "var(--ion)" }}>{b.label.toUpperCase()}</text>}
              </g>
            );
          })}
          {ticks.map((t, i) => (
            <g key={t}>
              <line x1={left} y1={sy(t)} x2={w - right} y2={sy(t)} stroke={i === 0 ? "var(--steel-deep)" : "var(--edge)"} />
              <text className="axis" x={left - 6} y={sy(t) + 3} textAnchor="end">{formatY(t)}</text>
            </g>
          ))}
          {rules?.map((r, i) => (
            <g key={i}>
              <line x1={left} y1={sy(r.y)} x2={w - right} y2={sy(r.y)} stroke={r.color ?? "var(--ion)"} strokeDasharray="3 4" opacity="0.7" />
              {r.label && <text className="axis" x={w - right} y={sy(r.y) - 4} textAnchor="end" style={{ fill: r.color ?? "var(--ion)" }}>{r.label}</text>}
            </g>
          ))}
          {series.map((s, i) => {
            const pts = s.points.filter((p) => isFinite(p.y));
            if (pts.length === 0) return null;
            const d = path(pts);
            const glow = s.glow ?? i === 0;
            return (
              <g key={i}>
                {s.fill && <path d={`${d} L${sx(pts[pts.length - 1].x).toFixed(1)},${sy(t0)} L${sx(pts[0].x).toFixed(1)},${sy(t0)} Z`} fill={`url(#${uid}-fill-${i})`} />}
                {glow && !s.dashed && <path d={d} fill="none" stroke={s.color} strokeWidth="4" opacity="0.45" filter={`url(#${uid}-glow)`} />}
                <path d={d} fill="none" stroke={s.dashed ? "var(--edge-strong)" : s.color} strokeWidth={s.dashed ? 1.5 : 2} strokeDasharray={s.dashed ? "2 4" : undefined} strokeLinejoin="round" />
              </g>
            );
          })}
          {maxPt && (
            <g>
              <circle cx={sx(maxPt.x)} cy={sy(maxPt.y)} r="8" fill="var(--lightbar)" opacity="0.2" />
              <circle cx={sx(maxPt.x)} cy={sy(maxPt.y)} r="3" fill="var(--lightbar)" />
              <text className="axis" x={sx(maxPt.x) + (sx(maxPt.x) > w - 60 ? -8 : 8)} y={sy(maxPt.y) - 5} textAnchor={sx(maxPt.x) > w - 60 ? "end" : "start"} style={{ fill: "var(--ink)" }}>{formatY(maxPt.y)}</text>
            </g>
          )}
          {endPt && (
            <g>
              <circle cx={sx(endPt.x)} cy={sy(endPt.y)} r="9" fill={series[0].color} opacity="0.2" />
              <circle cx={sx(endPt.x)} cy={sy(endPt.y)} r="3.5" fill={series[0].color} />
            </g>
          )}
          {xTicks?.map(([x, l], i) => (
            <text key={i} className="axis" x={sx(x)} y={height - 6} textAnchor={i === 0 ? "start" : i === xTicks.length - 1 ? "end" : "middle"}>{l}</text>
          ))}
        </svg>
      )}
    </div>
  );
}

export interface Bar { label: string; value: number; highlight?: boolean; title?: string; /** Overrides the series colour. */ color?: string }

/** Totals: steel bars, the current period in ion with a halo, the average as a dashed light line.
 *  Signed values split on the zero line: ion above, charge below. */
export function BarChart({ bars, height = 160, average, signed, formatY = fmtTick, label, color = "var(--steel)" }: {
  bars: Bar[]; height?: number; average?: number | null; signed?: boolean; formatY?: (v: number) => string; label: string; color?: string;
}) {
  const [ref, width] = useWidth<HTMLDivElement>();
  if (bars.length === 0) return <div ref={ref} className="caption">No data yet.</div>;
  const values = bars.map((b) => b.value);
  const lo = signed ? Math.min(0, ...values) : 0, hi = Math.max(0, ...values, average ?? 0);
  const ticks = niceTicks(lo, hi, 3);
  const t0 = ticks[0], t1 = ticks[ticks.length - 1];
  const left = 34, right = 4, top = 10, bottom = 20;
  const w = Math.max(width, 120), plotW = w - left - right, plotH = height - top - bottom;
  const sy = (y: number) => top + plotH - ((y - t0) / (t1 - t0 || 1)) * plotH;
  const slot = plotW / bars.length, bw = Math.max(2, Math.min(18, slot * 0.6));
  const every = Math.ceil(bars.length / Math.max(1, Math.floor(plotW / 44)));
  return (
    <div ref={ref}>
      {width > 0 && (
        <svg className="chart" width={w} height={height} role="img" aria-label={label}>
          {ticks.map((t) => (
            <g key={t}>
              <line x1={left} y1={sy(t)} x2={w - right} y2={sy(t)} stroke={t === 0 ? (signed ? "var(--edge-strong)" : "var(--steel-deep)") : "var(--edge)"} />
              <text className="axis" x={left - 6} y={sy(t) + 3} textAnchor="end">{formatY(t)}</text>
            </g>
          ))}
          {bars.map((b, i) => {
            const cx = left + slot * i + slot / 2;
            const y0 = sy(0), y1 = sy(b.value);
            const fill = b.color ?? (signed ? (b.value >= 0 ? "var(--ion)" : "var(--charge)") : b.highlight ? "var(--ion)" : color);
            return (
              <g key={i}>
                {b.title && <title>{b.title}</title>}
                {b.highlight && !signed && <rect x={cx - bw / 2 - 4} y={Math.min(y0, y1) - 2} width={bw + 8} height={Math.abs(y1 - y0) + 2} fill="var(--ion)" opacity="0.18" />}
                <rect x={cx - bw / 2} y={Math.min(y0, y1)} width={bw} height={Math.max(1, Math.abs(y1 - y0))} fill={fill} />
                {i % every === 0 && <text className="axis" x={cx} y={height - 5} textAnchor="middle">{b.label}</text>}
              </g>
            );
          })}
          {average != null && isFinite(average) && (
            <g>
              <line x1={left} y1={sy(average)} x2={w - right} y2={sy(average)} stroke="var(--lightbar)" strokeDasharray="3 4" opacity="0.6" />
              <text className="axis" x={w - right} y={sy(average) - 4} textAnchor="end">avg</text>
            </g>
          )}
        </svg>
      )}
    </div>
  );
}

/** Relationships: dots at 30% fill with a 1px stroke; area encodes weight; dashed light trend. */
export function ScatterChart({ points, height = 180, trend, xTicks, formatY = fmtTick, label, color = "var(--ion)" }: {
  points: (Point & { weight?: number })[]; height?: number; trend?: Point[]; xTicks?: [number, string][];
  formatY?: (v: number) => string; label: string; color?: string;
}) {
  const [ref, width] = useWidth<HTMLDivElement>();
  if (points.length === 0) return <div ref={ref} className="caption">Not enough drives yet.</div>;
  const xs = points.map((p) => p.x), ys = points.map((p) => p.y);
  const x0 = Math.min(...xs), x1 = Math.max(...xs);
  const ticks = niceTicks(Math.min(...ys), Math.max(...ys), 3);
  const t0 = ticks[0], t1 = ticks[ticks.length - 1];
  const left = 34, right = 8, top = 10, bottom = xTicks ? 22 : 6;
  const w = Math.max(width, 120), plotW = w - left - right, plotH = height - top - bottom;
  const sx = (x: number) => left + (x1 === x0 ? plotW / 2 : ((x - x0) / (x1 - x0)) * plotW);
  const sy = (y: number) => top + plotH - ((y - t0) / (t1 - t0 || 1)) * plotH;
  const maxW = Math.max(1, ...points.map((p) => p.weight ?? 1));
  return (
    <div ref={ref}>
      {width > 0 && (
        <svg className="chart" width={w} height={height} role="img" aria-label={label}>
          {ticks.map((t, i) => (
            <g key={t}>
              <line x1={left} y1={sy(t)} x2={w - right} y2={sy(t)} stroke={i === 0 ? "var(--steel-deep)" : "var(--edge)"} />
              <text className="axis" x={left - 6} y={sy(t) + 3} textAnchor="end">{formatY(t)}</text>
            </g>
          ))}
          <g fill={color} fillOpacity="0.3" stroke={color}>
            {points.map((p, i) => <circle key={i} cx={sx(p.x)} cy={sy(p.y)} r={2.5 + 5 * Math.sqrt((p.weight ?? 1) / maxW)} />)}
          </g>
          {trend && trend.length > 1 && (
            <path d={trend.map((p, i) => `${i ? "L" : "M"}${sx(p.x).toFixed(1)},${sy(p.y).toFixed(1)}`).join(" ")}
              fill="none" stroke="var(--lightbar)" strokeWidth="1.5" strokeDasharray="4 4" opacity="0.8" />
          )}
          {xTicks?.map(([x, l], i) => (
            <text key={i} className="axis" x={sx(x)} y={height - 6} textAnchor={i === 0 ? "start" : i === xTicks.length - 1 ? "end" : "middle"}>{l}</text>
          ))}
        </svg>
      )}
    </div>
  );
}

/** Legend swatches for a panel header. */
export function Legend({ items }: { items: { color: string; label: string }[] }): ReactNode {
  return (
    <span className="chart-legend">
      {items.map((i) => <span key={i.label}><i style={{ ["--swatch" as string]: i.color }} />{i.label}</span>)}
    </span>
  );
}
