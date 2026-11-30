// Sign in with an email link (Supabase Auth). No passwords to remember or leak.

import { useState } from "react";
import { supabase } from "../data/liveSource";
import { Button, Notice, Panel } from "../ui/components";
import { LogoMark } from "../ui/Glyph";

export function SignIn({ onBack }: { onBack: () => void }) {
  const [email, setEmail] = useState("");
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const send = async () => {
    setError(null);
    if (!/^\S+@\S+\.\S+$/.test(email.trim())) return setError("Enter the email address you want to sign in with.");
    setBusy(true);
    const { error } = await supabase().auth.signInWithOtp({ email: email.trim(), options: { emailRedirectTo: location.origin } });
    setBusy(false);
    if (error) setError(error.message);
    else setSent(true);
  };

  return (
    <div style={{ minHeight: "100dvh", display: "grid", placeItems: "center", padding: "var(--space-8) var(--space-4)" }}>
      <div style={{ width: "min(420px, 100%)", display: "flex", flexDirection: "column", gap: "var(--space-6)" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 12 }}><LogoMark width={48} /><span className="num" style={{ fontSize: 24, fontWeight: 600 }}>TeslaLink</span></div>
        <Panel title="Sign in">
          {sent ? (
            <>
              <p>Check <strong>{email.trim()}</strong> for a sign-in link. It opens TeslaLink here, signed in.</p>
              <span className="caption">No email after a minute? Look in spam, or send it again.</span>
              <div><Button variant="secondary" onClick={() => setSent(false)}>Use a different email</Button></div>
            </>
          ) : (
            <form className="stack" onSubmit={(e) => { e.preventDefault(); void send(); }}>
              <label className="field">
                <span className="tl-label">Email</span>
                <span className="input tl-cut"><input type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@example.com" autoFocus /></span>
              </label>
              {error && <Notice tone="taillight">{error}</Notice>}
              <Button type="submit" disabled={busy}>{busy ? "Sending…" : "Email me a sign-in link"}</Button>
            </form>
          )}
        </Panel>
        <Button variant="ghost" onClick={onBack}>Back</Button>
      </div>
    </div>
  );
}
