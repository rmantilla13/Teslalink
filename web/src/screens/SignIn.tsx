// Sign in with an email link (Supabase Auth). No passwords to remember or leak.

import { useId, useState } from "react";
import { BorderBeam } from "border-beam";
import { signInErrorMessage } from "../data/authLink";
import { supabase } from "../data/liveSource";
import { Button, Notice } from "../ui/components";
import { useMediaQuery, useResolvedTheme } from "../ui/media";

export function SignInForm({ initialError, invite = false, onSent }: {
  initialError?: string | null;
  /** Let the empty email field breathe a soft glow until it's focused or filled. */
  invite?: boolean;
  /** Called once a link has been sent. */
  onSent?: () => void;
}) {
  const [email, setEmail] = useState("");
  const [sent, setSent] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(initialError ?? null);
  const [focused, setFocused] = useState(false);
  const id = useId();
  const theme = useResolvedTheme();
  const reduced = useMediaQuery("(prefers-reduced-motion: reduce)");
  const forced = useMediaQuery("(forced-colors: active)");

  const send = async () => {
    const address = email.trim();
    setError(null);
    if (!/^\S+@\S+\.\S+$/.test(address)) return setError("Enter the email address you sign in with.");
    setBusy(true);
    const { error } = await supabase().auth.signInWithOtp({ email: address, options: { emailRedirectTo: `${location.origin}/` } });
    setBusy(false);
    if (error) setError(signInErrorMessage(error));
    else { setSent(address); onSent?.(); }
  };

  if (sent) {
    return (
      <div className="stack">
        <p style={{ margin: 0 }}>Check <strong>{sent}</strong> for a sign-in link. Opening it signs you in to TeslaLink.</p>
        <span className="caption">No email after a minute? Look in spam, or send it again. Each link works once.</span>
        <div><Button variant="secondary" onClick={() => setSent(null)}>Send another link</Button></div>
      </div>
    );
  }
  // The bloom invites the first action only; focus hands over to the ion frame, so two glows never stack.
  const glow = invite && !reduced && !forced && !focused && email.trim() === "" && !busy && !error;
  return (
    <form className="stack" onSubmit={(e) => { e.preventDefault(); void send(); }}>
      <div className="field">
        <label className="tl-label" htmlFor={id}>Email</label>
        {/* display goes through style: the beam injects its own <style>, which could outrank a class. */}
        <BorderBeam size="pulse-outside" colorVariant="mono" theme={theme}
          strength={theme === "dark" ? 0.7 : 0.55} active={glow} style={{ display: "block" }}>
          <span className="wl-field">
            <input id={id} type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)}
              onFocus={() => setFocused(true)} onBlur={() => setFocused(false)} placeholder="you@example.com" />
          </span>
        </BorderBeam>
      </div>
      {error && <Notice tone="taillight">{error}</Notice>}
      <Button type="submit" disabled={busy} className="wl-cta">{busy ? "Sending…" : "Email me a sign-in link"}</Button>
    </form>
  );
}
