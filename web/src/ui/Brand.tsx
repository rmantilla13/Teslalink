// The FZERO wordmark: the owner's logo as one vector path (from fzero logo.ai), in steel or plain
// ink, with the logo's light bar under it as on the app icon. The square mark (the F over the light
// bar) is the favicon and apple-touch-icon in public/.

import { useId } from "react";

/** The wordmark's box, in its own units (about 3.93 : 1). */
const W = 447.982;
const H = 114;
const D = "M97.7,0.1L94.7,23.8L43.7,23.8C41.3,23.8 39.6,24.3 38.6,25.3C37.6,26.3 37,27.7 36.7,29.5L34.6,45.6L91.8,45.6L88.9,68.8L31.7,68.8L26,113.8L0,113.8L11.2,26C13.4,8.7 23,0 40,0Z"
  + "M94.2,90.1L151.3,23.4L102.7,23.4L105.7,0L184.9,0L181.9,23.4L124.8,90.1L173.4,90.1L170.4,113.8L91.2,113.8Z"
  + "M189.2,0.1L272.4,0.1L269.4,23.8L212.2,23.8L209.4,45.7L266.6,45.7L263.7,68.9L206.5,68.9L204.5,84.5C204.3,86.3 204.5,87.7 205.3,88.7C206.1,89.7 207.6,90.2 210,90.2L260.9,90.2L257.9,113.9L200.2,113.9C183.2,113.9 175.9,105.2 178.1,87.9Z"
  + "M307.7,23.9C305.3,23.9 303.6,24.4 302.6,25.4C301.6,26.4 301,27.8 300.7,29.6L297.3,56.6L322,56.6C324.4,56.6 326.1,56.1 327.1,55.1C328.1,54.1 328.7,52.7 329,50.9L331.7,29.6C331.9,27.8 331.7,26.4 330.9,25.4C330.1,24.4 328.6,23.9 326.2,23.9Z"
  + "M290,114L264,114L275.2,26.2C277.4,8.9 287,0.2 304,0.2L336.1,0.2C353.1,0.2 360.4,8.9 358.2,26.2L354.7,53.7C352.7,69.5 344.4,78.1 330,79.5L354.3,113.9L321.8,113.9L298.8,79.7L294.4,79.7Z"
  + "M407.5,90.5C409.9,90.5 411.6,90 412.6,89C413.6,88 414.2,86.6 414.5,84.8L421.6,29.1C421.8,27.3 421.6,25.9 420.8,24.9C420,23.9 418.5,23.4 416.1,23.4L396.5,23.4C394.1,23.4 392.4,23.9 391.4,24.9C390.4,25.9 389.8,27.3 389.5,29.1L382.4,84.8C382.2,86.6 382.4,88 383.2,89C384,90 385.5,90.5 387.9,90.5Z"
  + "M378.5,114C361.5,114 354.2,105.3 356.4,88L364.2,26.3C366.4,9 376,0.3 393,0.3L425.5,0.3C442.5,0.3 449.8,9 447.6,26.3L439.8,88C437.6,105.3 428,114 411,114Z";

export function Wordmark({ height = 22, tone = "steel", bar = false, decorative = false, className }: {
  /** Height of the letters in CSS pixels; the width follows. CSS can override both (width: auto keeps the ratio). */
  height?: number;
  /** "steel": light-to-mid steel, dark steel in Daylight (--brand-steel-* in app.css). "ink": the text colour. */
  tone?: "steel" | "ink";
  /** The light bar under the letters. */
  bar?: boolean;
  /** Hidden from assistive tech, for a link that's already labelled. Otherwise it reads as "FZERO". */
  decorative?: boolean;
  className?: string;
}) {
  // useId's colons and guillemets don't belong in a url(#…) reference.
  const gradient = `fz-steel-${useId().replace(/[^A-Za-z0-9]/g, "")}`;
  return (
    <span className={className ? `wordmark ${className}` : "wordmark"}>
      <svg width={(height * W) / H} height={height} viewBox={`0 0 ${W} ${H}`} focusable="false"
        {...(decorative ? { "aria-hidden": true } : { role: "img", "aria-label": "FZERO" })}>
        {tone === "steel" && (
          <defs>
            <linearGradient id={gradient} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" style={{ stopColor: "var(--brand-steel-1)" }} />
              <stop offset="0.55" style={{ stopColor: "var(--brand-steel-2)" }} />
              <stop offset="1" style={{ stopColor: "var(--brand-steel-3)" }} />
            </linearGradient>
          </defs>
        )}
        {/* currentColor after the url() is the fallback if the gradient can't be found. */}
        <path fill={tone === "steel" ? `url(#${gradient}) currentColor` : "currentColor"} d={D} />
      </svg>
      {bar && <i className="wordmark__bar" aria-hidden="true" />}
    </span>
  );
}
