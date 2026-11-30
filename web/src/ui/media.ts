// Media-query, theme, font and WebGL2 helpers for the sign-in screen's effects.

import { useCallback, useSyncExternalStore } from "react";
import { usePrefs } from "../data/prefs";

/** Live matchMedia: re-renders when the query flips (OS reduced motion, colour scheme, width). */
export function useMediaQuery(query: string): boolean {
  const subscribe = useCallback((onChange: () => void) => {
    const mq = matchMedia(query);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, [query]);
  return useSyncExternalStore(subscribe, () => matchMedia(query).matches, () => false);
}

/** The theme actually on screen: the app's own setting, or the OS when it's "system". Never "auto". */
export function useResolvedTheme(): "dark" | "light" {
  const { theme } = usePrefs();
  const osLight = useMediaQuery("(prefers-color-scheme: light)");
  return theme === "system" ? (osLight ? "light" : "dark") : theme;
}

/** Resolves when the face is loaded, or fails, or after `timeoutMs`, whichever comes first. */
export function waitForFont(font: string, timeoutMs: number): Promise<void> {
  if (typeof document === "undefined" || !("fonts" in document)) return Promise.resolve();
  return Promise.race([
    document.fonts.load(font).then(() => undefined, () => undefined),
    new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
  ]);
}

let webgl2Cache: boolean | null = null;
/** True only if a WebGL2 context can really be created (not just that the API exists). Probed once. */
export function hasWebGL2(): boolean {
  if (webgl2Cache === null) {
    let ok = false;
    try {
      const gl = document.createElement("canvas").getContext("webgl2");
      ok = gl !== null;
      gl?.getExtension("WEBGL_lose_context")?.loseContext();
    } catch { ok = false; }
    webgl2Cache = ok;
  }
  return webgl2Cache;
}
