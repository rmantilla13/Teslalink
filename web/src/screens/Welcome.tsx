// The first screen: what TeslaLink does, and signing in.

import { liveAvailable } from "../data/liveSource";
import { Notice, Panel } from "../ui/components";
import { CarRender } from "../ui/CarRender";
import { LogoMark } from "../ui/Glyph";
import { SignInForm } from "./SignIn";

export function Welcome({ linkError }: { linkError: string | null }) {
  return (
    <div style={{ minHeight: "100dvh", display: "grid", placeItems: "center", padding: "var(--space-8) var(--space-4)" }}>
      <div style={{ width: "min(960px, 100%)", display: "flex", flexDirection: "column", gap: "var(--space-8)" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
          <LogoMark width={54} />
          <span className="num" style={{ fontSize: 26, fontWeight: 600 }}>TeslaLink</span>
        </div>
        <div className="grid-2 grid-2--stretch">
          <Panel hero>
            <div style={{ display: "grid", placeItems: "center", padding: "var(--space-6) 0 var(--space-2)" }}><CarRender name="Your car" charging width={360} /></div>
            <h1 className="t-display">Every drive and charge, logged for you</h1>
            <p className="muted">
              TeslaLink's server reads your Tesla around the clock and keeps the history: routes and efficiency,
              charging curves and cost, battery health and what your car loses while it's parked.
            </p>
          </Panel>
          <Panel title="Sign in">
            {liveAvailable ? <SignInForm initialError={linkError} /> : (
              <Notice tone="amber">
                This copy of TeslaLink isn't connected to its Supabase project. Set VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY, then build it again.
              </Notice>
            )}
            <span className="caption" style={{ marginTop: "auto", paddingTop: "var(--space-4)" }}>
              Read-only: TeslaLink never unlocks, starts or wakes your car.
            </span>
          </Panel>
        </div>
      </div>
    </div>
  );
}
