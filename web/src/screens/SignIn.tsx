// Sign in with an email link (Supabase Auth). No passwords to remember or leak.

import { useState } from "react";
import { signInErrorMessage } from "../data/authLink";
import { supabase } from "../data/liveSource";
import { Button, Notice } from "../ui/components";

export function SignInForm({ initialError }: { initialError?: string | null }) {
  const [email, setEmail] = useState("");
  const [sent, setSent] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(initialError ?? null);

  const send = async () => {
    const address = email.trim();
    setError(null);
    if (!/^\S+@\S+\.\S+$/.test(address)) return setError("Enter the email address you sign in with.");
    setBusy(true);
    const { error } = await supabase().auth.signInWithOtp({ email: address, options: { emailRedirectTo: `${location.origin}/` } });
    setBusy(false);
    if (error) setError(signInErrorMessage(error));
    else setSent(address);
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
  return (
    <form className="stack" onSubmit={(e) => { e.preventDefault(); void send(); }}>
      <label className="field">
        <span className="tl-label">Email</span>
        <span className="input tl-cut"><input type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@example.com" /></span>
      </label>
      {error && <Notice tone="taillight">{error}</Notice>}
      <Button type="submit" disabled={busy}>{busy ? "Sending…" : "Email me a sign-in link"}</Button>
    </form>
  );
}
