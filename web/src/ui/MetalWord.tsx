// "logged." in liquid metal (metal-fx MetalText) over a static steel word. The static word shows
// until the metal paints, and whenever the metal can't or shouldn't run (Daylight, reduced motion,
// forced colours, no WebGL2). The metal runs in its own React root, outside <StrictMode>: the
// simulated double mount freezes metal-fx's shared renderer in development.
//
// The shimmer is time-limited (WCAG 2.2.2: nothing moves for more than 5 s on its own). It plays
// once on arrival, then the word rests as static steel for the life of the page. MetalText has no
// documented `paused` prop, so resting means unmounting it.

import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { createRoot, type Root } from "react-dom/client";
import { hasWebGL2, waitForFont } from "./media";

/** How long the metal shows before it rests, from its first frame. Plus the 300 ms crossfade, under 5 s. */
const RUN_MS = 4500;
/** If the metal hasn't shown by then (slow GPU, or a metal-fx that no longer reveals as 2.0.11 does), give up. */
const GIVE_UP_MS = 4000;
/** The crossfade back to the static word (.wl-metal__host's transition), so the unmount isn't seen. */
const FADE_MS = 300;

export function MetalWord({ text, font, enabled, reflectOn }: {
  text: string;
  /** CSS font shorthand. Canvas can't read CSS vars, so this is a literal, and the static word uses the same one. */
  font: string;
  enabled: boolean;
  /** The plain text beside the word that catches the metal's reflection (dark only). */
  reflectOn: RefObject<HTMLSpanElement | null>;
}) {
  const host = useRef<HTMLSpanElement>(null);
  const [live, setLive] = useState(false);
  // Once the metal has run (or given up) it stays off, even if the effect re-runs for a new font
  // (a phone rotating across the breakpoint) or a theme change.
  const rested = useRef(false);
  // When the metal first showed, so a re-run only gets what's left of RUN_MS.
  const shownAt = useRef<number | null>(null);

  useEffect(() => {
    const container = host.current;
    // A theme flip mid-run clears the rest timer; if the run's time is already used up, stay rested.
    if (shownAt.current !== null && performance.now() - shownAt.current >= RUN_MS) rested.current = true;
    if (!enabled || !container || rested.current) return;
    let cancelled = false;
    let root: Root | null = null;
    let mount: HTMLSpanElement | null = null;
    let watch: MutationObserver | null = null;
    let giveUp: ReturnType<typeof setTimeout> | undefined;
    let rest: ReturnType<typeof setTimeout> | undefined;

    // Tears the metal down: the root, its node, the shared renderer's loop for it, and the reflection
    // layer it added to the lead line. Clears root and mount first, so it never runs twice.
    const teardown = (delay: number) => {
      clearTimeout(giveUp); clearTimeout(rest);
      watch?.disconnect();
      setLive(false);
      const r = root, m = mount;
      root = null; mount = null;
      // Deferred: unmounting a root synchronously while React is rendering logs a warning.
      if (r) setTimeout(() => { r.unmount(); m?.remove(); }, delay);
    };
    const retire = () => {
      if (cancelled) return;
      rested.current = true;
      teardown(FADE_MS);
    };

    // Created a frame later, so StrictMode's immediate dev cleanup cancels the first run and only one
    // root (and one renderer) is ever made. The WebGL2 probe is here too, after first paint, not in render.
    const raf = requestAnimationFrame(() => {
      if (!hasWebGL2()) return;
      void (async () => {
        await waitForFont(font, 1500); // the canvas must rasterise Chakra Petch, not the fallback
        const { MetalText, useMetalTextReflection } = await import("metal-fx");
        if (cancelled) return;
        function Word() {
          useMetalTextReflection(reflectOn);
          const targets = useMemo(() => [{ ref: reflectOn, strength: 0.4 }], []);
          return <MetalText font={font} color="#e3e8ec" strength={0.7} reflectionTargets={targets}>{text}</MetalText>;
        }
        // A fresh node per run, so a breakpoint or theme change never calls createRoot twice on one element.
        const node = document.createElement("span");
        node.className = "wl-metal__mount";
        container.appendChild(node);
        // The metal stays hidden until its first frame. Swap the static word out only once it shows,
        // so a slow shader compile never leaves the headline blank.
        // Relies on metal-fx 2.0.11 setting an inline `visibility: visible` on .metal-fx-root after its
        // first frame (undocumented). Recheck on upgrade; if that changes, GIVE_UP_MS keeps the static word.
        watch = new MutationObserver(() => {
          if (node.querySelector<HTMLElement>(".metal-fx-root")?.style.visibility !== "visible") return;
          watch?.disconnect();
          clearTimeout(giveUp);
          shownAt.current ??= performance.now();
          rest = setTimeout(retire, Math.max(0, RUN_MS - (performance.now() - shownAt.current)));
          setLive(true);
        });
        watch.observe(node, { subtree: true, childList: true, attributes: true, attributeFilter: ["style"] });
        mount = node;
        root = createRoot(node);
        root.render(<Word />);
        giveUp = setTimeout(retire, GIVE_UP_MS);
      })();
    });
    return () => {
      cancelled = true;
      cancelAnimationFrame(raf);
      teardown(0);
    };
  }, [enabled, font, text, reflectOn]);

  return (
    <span className="wl-metal" data-live={live || undefined} aria-hidden="true">
      <span className="wl-metal__static" style={{ font }}>{text}</span>
      <span ref={host} className="wl-metal__host" />
    </span>
  );
}
