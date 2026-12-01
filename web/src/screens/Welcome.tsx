// The first screen, signed out: what TeslaLink does, and signing in. A graphite showroom after
// hours: one strip of light on the floor line (the logo's light bar at room scale), the sign-in
// card lit from above, "logged." in liquid metal. No car.

import { useEffect, useRef, useState } from "react";
import { liveAvailable } from "../data/liveSource";
import { Notice } from "../ui/components";
import { Glyph, LogoMark } from "../ui/Glyph";
import { MetalWord } from "../ui/MetalWord";
import { useMediaQuery, useResolvedTheme } from "../ui/media";
import { SetPasswordForm, SignInForm } from "./SignIn";
import "../styles/welcome.css";

// The metal word's size. The canvas can't read CSS, so the static word uses these same literals.
const PHONE = "(max-width: 600px)";
const FONT_WIDE = '600 76px/80px "Chakra Petch", Barlow, system-ui, sans-serif';
const FONT_PHONE = '600 56px/60px "Chakra Petch", Barlow, system-ui, sans-serif';

export function Welcome({ linkError, setPassword }: {
  linkError: string | null;
  /** Arrived from a "set a new password" link: the card asks for it instead of signing in. */
  setPassword?: { email: string | null; onDone: () => void };
}) {
  const theme = useResolvedTheme();
  const osDark = useMediaQuery("(prefers-color-scheme: dark)");
  const reduced = useMediaQuery("(prefers-reduced-motion: reduce)");
  const forced = useMediaQuery("(forced-colors: active)");
  const phone = useMediaQuery(PHONE);
  const leadRef = useRef<HTMLSpanElement>(null);

  // The strip's sweep: once on arrival, again when a link is sent. Never a loop; a trigger mid-pass is ignored.
  const [sweep, setSweep] = useState({ n: 0, running: true });
  const replay = () => setSweep((s) => (s.running ? s : { n: s.n + 1, running: true }));

  // The field's glow starts once the card's light bar has settled (its flare ends at 1350 ms), and it
  // stops on its own: border-beam fades it in over 0.6 s and out over 0.5 s, so it shows for 5 s in
  // all (WCAG 2.2.2). It never re-arms.
  const [entered, setEntered] = useState(false);
  const [inviteDone, setInviteDone] = useState(false);
  useEffect(() => {
    const start = setTimeout(() => setEntered(true), 1400);
    const stop = setTimeout(() => setInviteDone(true), 5900);
    return () => { clearTimeout(start); clearTimeout(stop); };
  }, []);

  // MetalText has no theme or paused prop, and its tuning follows the OS, so it runs only when the
  // app AND the OS are dark, motion is allowed and colours aren't forced. MetalWord checks WebGL2
  // itself, after first paint, and rests the metal after one short run.
  const metal = theme === "dark" && osDark && !reduced && !forced;

  return (
    <div className="welcome">
      <header className="wl-head">
        <span className="wl-mark"><LogoMark width={44} /></span>
        <span className="wl-wordmark">TeslaLink</span>
      </header>

      <main className="wl-stage">
        <div className="wl-copy">
          <span className="tl-label">Drive and charge log</span>
          <h1 className="wl-h1">
            <span className="visually-hidden">Every drive and charge, logged.</span>
            <span ref={leadRef} className="wl-h1__lead" aria-hidden="true">Every drive and charge,</span>
            <MetalWord text="logged." font={phone ? FONT_PHONE : FONT_WIDE} enabled={metal} reflectOn={leadRef} />
          </h1>
          <p className="wl-lede">TeslaLink's server reads your car around the clock and keeps the history for you.</p>
        </div>

        <div className="wl-card-wrap">
          <section className="wl-card" aria-labelledby="wl-card-title">
            <div className="wl-card__plate tl-cut" aria-hidden="true">
              <div className="wl-card__face tl-cut"><div className="wl-card__bar" /></div>
            </div>
            <div className="wl-card__body">
              <header className="wl-card__head"><h2 id="wl-card-title" className="tl-label">{setPassword ? "Set a new password" : "Sign in"}</h2></header>
              <p className="wl-card__intro">{setPassword
                ? `Choose a new password${setPassword.email ? ` for ${setPassword.email}` : ""}. You'll sign in with it from now on.`
                : "Sign in with your email and password."}</p>
              {setPassword ? <SetPasswordForm onDone={setPassword.onDone} submitLabel="Save and continue" />
                : liveAvailable ? <SignInForm initialError={linkError} invite={entered && !inviteDone} onSent={replay} /> : (
                <Notice tone="amber">
                  This copy of TeslaLink isn't connected to its Supabase project. Set VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY, then build it again.
                </Notice>
              )}
              <p className="wl-card__foot"><Glyph name="lock" size={14} /><span>TeslaLink lets your car sleep and never wakes it on its own. Car controls are for the owner only, and it never starts the car.</span></p>
            </div>
          </section>
        </div>
      </main>

      <div className="wl-strip" aria-hidden="true">
        <i className="wl-strip__line" />
        <i key={sweep.n} className="wl-strip__sweep" style={sweep.n > 0 ? { animationDelay: "0ms" } : undefined}
          onAnimationEnd={() => setSweep((s) => ({ ...s, running: false }))} />
      </div>

      <footer className="wl-floor">
        <ul className="wl-placard" aria-label="What TeslaLink logs">
          <li><span className="tl-label">Drives</span><span className="wl-placard__value">Routes and efficiency</span></li>
          <li><span className="tl-label">Charging</span><span className="wl-placard__value">Curves and cost</span></li>
          <li><span className="tl-label">Battery</span><span className="wl-placard__value">Health and drain while parked</span></li>
        </ul>
      </footer>
    </div>
  );
}
