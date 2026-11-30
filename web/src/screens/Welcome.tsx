// The first screen: what TeslaLink does, and the two ways in.

import { Button, Panel } from "../ui/components";
import { CarRender } from "../ui/CarRender";
import { LogoMark } from "../ui/Glyph";

export function Welcome({ onDemo, liveAvailable, onSignIn }: { onDemo: () => void; liveAvailable: boolean; onSignIn?: () => void }) {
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
          <Panel title="Get started">
            <ul className="stack" style={{ margin: 0, paddingLeft: 18, gap: "var(--space-2)" }}>
              <li>Drives with the route, speed, power and elevation.</li>
              <li>Charging sessions with the curve, energy from the wall and cost at your tariff.</li>
              <li>Insights: efficiency by temperature, battery health, parked drain.</li>
              <li>Read-only: TeslaLink never unlocks, starts or wakes your car.</li>
            </ul>
            <div style={{ display: "flex", flexDirection: "column", gap: "var(--space-3)", marginTop: "auto", paddingTop: "var(--space-4)" }}>
              <Button onClick={onSignIn} disabled={!liveAvailable}>Sign in</Button>
              <Button variant="secondary" onClick={onDemo}>Explore with a demo car</Button>
              {!liveAvailable && <span className="caption">Signing in needs the TeslaLink server, which isn't set up on this site yet. The demo runs entirely in your browser.</span>}
            </div>
          </Panel>
        </div>
      </div>
    </div>
  );
}
