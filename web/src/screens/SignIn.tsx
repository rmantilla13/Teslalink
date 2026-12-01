// Sign in with an email and password (Supabase Auth). "Forgot password?" emails a link that opens
// the site signed in and asks for a new password (also how an account made with the old email-link
// sign-in gets its first password). Accounts aren't created here: new sign-ups are off.

import { useId, useState } from "react";
import { BorderBeam } from "border-beam";
import { MIN_PASSWORD, passwordErrorMessage, signInErrorMessage } from "../data/authLink";
import { supabase } from "../data/liveSource";
import { Button, Notice } from "../ui/components";
import { useMediaQuery, useResolvedTheme } from "../ui/media";

const looksLikeEmail = (s: string) => /^\S+@\S+\.\S+$/.test(s);

export function SignInForm({ initialError, invite = false, onSent }: {
  initialError?: string | null;
  /** Let the empty email field breathe a soft glow until it's focused or filled. */
  invite?: boolean;
  /** Called once a password link has been sent. */
  onSent?: () => void;
}) {
  const [mode, setMode] = useState<"sign-in" | "forgot">("sign-in");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [sent, setSent] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(initialError ?? null);
  const [focused, setFocused] = useState(false);
  const emailId = useId();
  const passwordId = useId();
  const theme = useResolvedTheme();
  const reduced = useMediaQuery("(prefers-reduced-motion: reduce)");
  const forced = useMediaQuery("(forced-colors: active)");

  const signIn = async () => {
    const address = email.trim();
    setError(null);
    if (!looksLikeEmail(address)) return setError("Enter the email address you sign in with.");
    if (!password) return setError("Enter your password.");
    setBusy(true);
    const { error } = await supabase().auth.signInWithPassword({ email: address, password });
    setBusy(false);
    // Success needs nothing here: the session change takes the site past this screen.
    if (error) setError(signInErrorMessage(error));
  };

  const sendLink = async () => {
    const address = email.trim();
    setError(null);
    if (!looksLikeEmail(address)) return setError("Enter the email address you sign in with.");
    setBusy(true);
    const { error } = await supabase().auth.resetPasswordForEmail(address, { redirectTo: `${location.origin}/` });
    setBusy(false);
    if (error) setError(signInErrorMessage(error));
    else { setSent(address); onSent?.(); }
  };

  if (sent) {
    return (
      <div className="stack">
        <p style={{ margin: 0 }}>If <strong>{sent}</strong> has an account, an email is on its way with a link to set a new password.</p>
        <span className="caption">No email after a minute? Look in spam. Each link works once.</span>
        <div><Button variant="secondary" onClick={() => { setSent(null); setMode("sign-in"); }}>Back to sign in</Button></div>
      </div>
    );
  }

  // The bloom invites the first action only; focus hands over to the ion frame, so two glows never stack.
  const glow = invite && !reduced && !forced && !focused && email.trim() === "" && !busy && !error;
  const emailField = (
    <div className="field">
      <label className="tl-label" htmlFor={emailId}>Email</label>
      {/* display goes through style: the beam injects its own <style>, which could outrank a class. */}
      <BorderBeam size="pulse-outside" colorVariant="mono" theme={theme}
        strength={theme === "dark" ? 0.7 : 0.55} active={glow} style={{ display: "block" }}>
        <span className="wl-field">
          <input id={emailId} type="email" autoComplete={mode === "sign-in" ? "username" : "email"} value={email}
            onChange={(e) => setEmail(e.target.value)} onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}
            placeholder="you@example.com" />
        </span>
      </BorderBeam>
    </div>
  );

  if (mode === "forgot") {
    return (
      <form className="stack" onSubmit={(e) => { e.preventDefault(); void sendLink(); }}>
        <p style={{ margin: 0 }}>Enter your email and we'll send a link to set a new password.</p>
        {emailField}
        {error && <Notice tone="taillight">{error}</Notice>}
        <Button type="submit" disabled={busy} className="wl-cta">{busy ? "Sending…" : "Email me a link"}</Button>
        <div><Button variant="ghost" className="tl-btn--sm" onClick={() => { setError(null); setMode("sign-in"); }}>Back to sign in</Button></div>
      </form>
    );
  }

  return (
    <form className="stack" onSubmit={(e) => { e.preventDefault(); void signIn(); }}>
      {emailField}
      <div className="field">
        <label className="tl-label" htmlFor={passwordId}>Password</label>
        <span className="wl-field">
          <input id={passwordId} type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
        </span>
      </div>
      {error && <Notice tone="taillight">{error}</Notice>}
      <Button type="submit" disabled={busy} className="wl-cta">{busy ? "Signing in…" : "Sign in"}</Button>
      <div><Button variant="ghost" className="tl-btn--sm" onClick={() => { setError(null); setMode("forgot"); }}>Forgot password, or never set one?</Button></div>
    </form>
  );
}

/** A new password, typed twice: after a "set a new password" link, and in Settings. */
export function SetPasswordForm({ onDone, submitLabel = "Save password", cancel, inSettings = false }: {
  onDone: () => void;
  submitLabel?: string;
  cancel?: () => void;
  /** Settings' field style instead of the sign-in card's. */
  inSettings?: boolean;
}) {
  const fieldClass = inSettings ? "input tl-cut" : "wl-field";
  const [password, setPassword] = useState("");
  const [again, setAgain] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const newId = useId();
  const againId = useId();

  const save = async () => {
    setError(null);
    if (password.length < MIN_PASSWORD) return setError(`Use at least ${MIN_PASSWORD} characters.`);
    if (password !== again) return setError("The two passwords don't match.");
    setBusy(true);
    const { error } = await supabase().auth.updateUser({ password });
    setBusy(false);
    if (error) setError(passwordErrorMessage(error));
    else onDone();
  };

  return (
    <form className="stack" onSubmit={(e) => { e.preventDefault(); void save(); }}>
      <div className="field">
        <label className="tl-label" htmlFor={newId}>New password</label>
        <span className={fieldClass}><input id={newId} type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} /></span>
      </div>
      <div className="field">
        <label className="tl-label" htmlFor={againId}>New password again</label>
        <span className={fieldClass}><input id={againId} type="password" autoComplete="new-password" value={again} onChange={(e) => setAgain(e.target.value)} /></span>
      </div>
      <span className="caption">At least {MIN_PASSWORD} characters. A long phrase is easiest to remember.</span>
      {error && <Notice tone="taillight">{error}</Notice>}
      <span style={{ display: "flex", gap: "var(--space-2)", flexWrap: "wrap" }}>
        <Button type="submit" disabled={busy}>{busy ? "Saving…" : submitLabel}</Button>
        {cancel && <Button variant="ghost" onClick={cancel}>Cancel</Button>}
      </span>
    </form>
  );
}
