// Settings' server side: the server's setup, Tesla accounts and which cars are logged, what logging
// costs, and who's signed in.

import { useCallback, useEffect, useState } from "react";
import { api, ApiError, type AccountsResponse, type KeysResponse, type PartnerRegion, type SetupResponse, type TeslaRegion } from "../data/api";
import { supabase } from "../data/liveSource";
import { Button, Empty, Notice, Panel, Segmented, StateChip, type Tone } from "../ui/components";
import { SetPasswordForm } from "./SignIn";

const REGIONS: Record<TeslaRegion, string> = { na: "North America, Asia-Pacific", eu: "Europe, Middle East, Africa", cn: "China" };
const REGION_SHORT: Record<TeslaRegion, string> = { na: "North America", eu: "Europe", cn: "China" };

export function suggestedRegion(): TeslaRegion {
  try {
    const r = new Intl.Locale(navigator.language).maximize().region;
    if (r === "CN") return "cn";
    const eu = ["GB", "IE", "FR", "DE", "NL", "BE", "LU", "CH", "AT", "IT", "ES", "PT", "DK", "NO", "SE", "FI", "IS", "PL", "CZ", "SK", "HU", "SI", "HR", "RO", "BG", "GR", "CY", "MT", "EE", "LV", "LT", "TR", "IL", "AE", "SA", "QA", "JO", "ZA", "MA"];
    return r && eu.includes(r) ? "eu" : "na";
  } catch { return "na"; }
}

const cars = (n: number) => (n === 1 ? "1 car" : `${n} cars`);

export function Connection({ email }: { email: string | null }) {
  const [data, setData] = useState<AccountsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [region, setRegion] = useState<TeslaRegion>(suggestedRegion);
  const [busy, setBusy] = useState(false);
  const [keys, setKeys] = useState<Record<string, KeysResponse | string>>({});
  const notice = new URLSearchParams(location.search).get("tesla");

  const load = useCallback(() => api.accounts().then((d) => {
    setData(d);
    // Time-of-use prices are in local time and the server runs in UTC: keep it told where you are.
    const here = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (here && d.timeZone !== here) void api.saveSettings({ timeZone: here }).catch(() => {});
  }, (e: Error) => setError(e.message)), []);
  useEffect(() => { void load(); }, [load]);

  const connect = async (reconnectId?: string, r = region, control = false) => {
    setBusy(true);
    setError(null);
    try {
      const { url } = await api.connect(r, reconnectId, control);
      location.assign(url);
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };

  const checkKeys = async (accountId: string) => {
    setKeys((k) => ({ ...k, [accountId]: "Asking Tesla…" }));
    try {
      const r = await api.keys(accountId);
      setKeys((k) => ({ ...k, [accountId]: r }));
    } catch (e) {
      setKeys((k) => ({ ...k, [accountId]: (e as Error).message }));
    }
  };

  const checkForCars = async (accountId: string) => {
    setBusy(true);
    setError(null);
    setInfo(null);
    try {
      const r = await api.refresh(accountId);
      setInfo(r.added ? `Added ${cars(r.added)}. They're logged from the next minute.` : `No new cars: Tesla lists ${cars(r.cars)} on this account, all logged already.`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
      void load();
    }
  };

  return (
    <>
      <ServerSetup />
      <Panel title="Tesla accounts">
        {notice === "linked" && <Notice tone="charge">Tesla account linked. Its cars are logged from now on.</Notice>}
        {notice && notice !== "linked" && <Notice tone="taillight">{notice}</Notice>}
        {error && <Notice tone="taillight">{error}</Notice>}
        {info && <Notice tone="charge">{info}</Notice>}
        {!data ? (!error && <span className="caption">Loading…</span>) : data.accounts.length === 0 ? (
          <Empty glyph="link" title="No Tesla account linked">Link one to start logging its cars. FZERO reads data and lets the car sleep; it wakes a car only when you press Wake.</Empty>
        ) : (
          <div className="rows" style={{ margin: "0 calc(-1 * var(--space-4))" }}>
            {data.accounts.map((a) => (
              <div key={a.id} className="row" style={{ alignItems: "flex-start" }}>
                <span className="row__main">
                  <span className="row__title">{a.email ?? a.name ?? "Tesla account"}</span>
                  <span className="row__sub">{REGIONS[a.region]} · {cars(a.vehicles.length)}{a.vehicles.length ? `: ${a.vehicles.map((v) => v.displayName).join(", ")}` : ""}</span>
                  {a.statusDetail && <span className="row__sub" style={{ whiteSpace: "normal", color: a.status === "connected" ? undefined : "var(--amber)" }}>{a.statusDetail}</span>}
                  {a.vehicles.map((v) => (
                    <label key={v.vin} className="row__sub" style={{ display: "flex", gap: 8, alignItems: "center", whiteSpace: "normal" }}>
                      <input type="checkbox" checked={v.pollingEnabled} onChange={async (e) => {
                        await api.setPolling(v.vin, e.target.checked).catch((err: Error) => setError(err.message));
                        void load();
                      }} />
                      Log {v.displayName}{v.pollError ? ` · last error: ${v.pollError}` : ""}
                    </label>
                  ))}
                  <span className="row__sub" style={{ whiteSpace: "normal" }}>
                    Car controls: {!a.controlAccess ? "not granted yet" : a.chargingAccess ? "access granted" : "granted, except charging (grant again to add it)"}
                  </span>
                  <KeyList result={keys[a.id]} />
                  <span style={{ display: "flex", gap: "var(--space-2)", marginTop: 6, flexWrap: "wrap" }}>
                    {a.status === "needs_reconnect"
                      ? <Button onClick={() => void connect(a.id, a.region, a.controlAccess)} disabled={busy}>Reconnect</Button>
                      : <Button variant="secondary" onClick={() => void checkForCars(a.id)} disabled={busy}>Check for cars</Button>}
                    {!(a.controlAccess && a.chargingAccess) && a.status !== "needs_reconnect" && (
                      <Button variant="secondary" onClick={() => void connect(a.id, a.region, true)} disabled={busy}
                        title="Signs in to Tesla again, asking for the command scopes. Add them to your app at developer.tesla.com first.">
                        Grant control access
                      </Button>
                    )}
                    <Button variant="ghost" onClick={() => void checkKeys(a.id)}>Check keys</Button>
                    <Button variant="danger" onClick={async () => {
                      if (!confirm(`Stop logging ${a.email ?? "this account"}'s cars? Their history stays.`)) return;
                      await api.disconnect(a.id).catch((e: Error) => setError(e.message));
                      void load();
                    }}>Disconnect</Button>
                  </span>
                </span>
                <StateChip state={a.status === "connected" ? "online" : "alert"} label={a.status === "connected" ? "Connected" : a.status === "needs_reconnect" ? "Sign in again" : "Problem"} />
              </div>
            ))}
          </div>
        )}
        <div className="stack" style={{ gap: "var(--space-2)", paddingTop: "var(--space-2)" }}>
          <span className="tl-label">Tesla region for a new account</span>
          <Segmented<TeslaRegion> label="Tesla region" options={["na", "eu", "cn"]} value={region} onChange={setRegion} format={(r) => REGION_SHORT[r]} />
          <div><Button onClick={() => void connect()} disabled={busy}>{busy ? "Working…" : data?.accounts.length ? "Add Tesla account" : "Connect Tesla account"}</Button></div>
        </div>
      </Panel>
      {data && <Costs data={data} />}
      <Panel title="Signed in">
        {email && <span>{email}</span>}
        <PasswordChange />
        <div><Button variant="secondary" onClick={() => void supabase().auth.signOut()}>Sign out</Button></div>
      </Panel>
    </>
  );
}

/** For the owner: which server settings are missing, whether the public key is served, and
 *  registering the site with Tesla. Hidden from everyone else (the server answers 403). */
function ServerSetup() {
  const [setup, setSetup] = useState<SetupResponse | null>(null);
  const [hidden, setHidden] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [region, setRegion] = useState<PartnerRegion>(() => (suggestedRegion() === "eu" ? "eu" : "na"));
  const [tesla, setTesla] = useState<{ busy: boolean; tone: Tone; message: string | null }>({ busy: false, tone: "charge", message: null });

  useEffect(() => {
    api.setup().then(setSetup, (e: Error) => {
      if (e instanceof ApiError && e.status === 403) setHidden(true);
      else setError(e.message);
    });
  }, []);
  if (hidden) return null;

  const missing = setup?.settings.filter((s) => !s.set || s.problem) ?? [];
  const keyOk = setup?.publicKey === "ok";

  const askTesla = async (register: boolean) => {
    setTesla({ busy: true, tone: "charge", message: null });
    try {
      const r = await api.partner(region, register);
      setTesla(r.registered
        ? { busy: false, tone: "charge", message: `${r.domain} is registered with Tesla in ${REGION_SHORT[region]}.` }
        : { busy: false, tone: "amber", message: `${r.domain} isn't registered with Tesla in ${REGION_SHORT[region]} yet.` });
    } catch (e) {
      setTesla({ busy: false, tone: "taillight", message: (e as Error).message });
    }
  };

  return (
    <Panel title="Server setup">
      {error && <Notice tone="taillight">{error}</Notice>}
      {!setup ? (!error && <span className="caption">Checking…</span>) : (
        <>
          {missing.length === 0 && keyOk ? <span className="caption">Everything the server needs is in place.</span> : (
            <>
              <span className="caption">
                Add what's missing in Vercel (the project's Settings › Environment Variables), then redeploy: settings take effect from the next deployment.
              </span>
              <div className="rows" style={{ margin: "0 calc(-1 * var(--space-4))" }}>
                {missing.map((s) => (
                  <div key={s.name} className="row" style={{ alignItems: "flex-start" }}>
                    <span className="row__main">
                      <span className="row__title num" style={{ overflowWrap: "anywhere" }}>{s.name}</span>
                      <span className="row__sub" style={{ whiteSpace: "normal" }}>{s.problem ?? s.what}</span>
                    </span>
                    <StateChip state="alert" label={s.set ? "Check" : "Missing"} />
                  </div>
                ))}
                {!keyOk && (
                  <div className="row" style={{ alignItems: "flex-start" }}>
                    <span className="row__main">
                      <span className="row__title">Public key</span>
                      <span className="row__sub" style={{ whiteSpace: "normal", overflowWrap: "anywhere" }}>
                        Tesla downloads it from {setup.origin}{setup.publicKeyPath} when the site registers. It ships with the site; redeploy if it's missing.
                      </span>
                    </span>
                    <StateChip state="alert" label={setup.publicKey === "missing" ? "Missing" : "Unreadable"} />
                  </div>
                )}
              </div>
            </>
          )}
          <div className="stack" style={{ gap: "var(--space-2)", paddingTop: "var(--space-2)" }}>
            <span className="tl-label">Registered with Tesla</span>
            <span className="caption">Tesla answers the site's requests in a region only once the site is registered there. Do it once per region, before connecting an account.</span>
            <Segmented<PartnerRegion> label="Region to register" options={["na", "eu"]} value={region} onChange={setRegion} format={(r) => REGION_SHORT[r]} />
            <span style={{ display: "flex", gap: "var(--space-2)", flexWrap: "wrap" }}>
              <Button onClick={() => void askTesla(true)} disabled={tesla.busy || !keyOk}>{tesla.busy ? "Asking Tesla…" : "Register with Tesla"}</Button>
              <Button variant="secondary" onClick={() => void askTesla(false)} disabled={tesla.busy}>Check</Button>
            </span>
            {tesla.message && <Notice tone={tesla.tone}>{tesla.message}</Notice>}
          </div>
        </>
      )}
    </Panel>
  );
}

/** Whether each car has TeslaLink's virtual key (car controls need it), with the link that adds it. */
function KeyList({ result }: { result: KeysResponse | string | undefined }) {
  if (result == null) return null;
  if (typeof result === "string") return <span className="row__sub" style={{ whiteSpace: "normal" }}>{result}</span>;
  const missing = result.cars.some((c) => c.paired !== true);
  return (
    <span className="row__sub" style={{ display: "flex", flexDirection: "column", gap: 2, whiteSpace: "normal" }}>
      {result.cars.map((c) => (
        <span key={c.vin}>
          {c.displayName}: {c.paired ? "FZERO's key is on the car" : c.paired === false ? "no FZERO key yet" : "Tesla didn't say"}
          {c.protocolRequired ? " · signed commands only" : ""}
        </span>
      ))}
      {missing && (
        <span>
          On your phone, open <a href={result.pairingLink} target="_blank" rel="noreferrer">{result.pairingLink.replace(/^https:\/\//, "")}</a> and
          approve the key in the Tesla app, then check again.
        </span>
      )}
    </span>
  );
}

function Costs({ data }: { data: AccountsResponse }) {
  const u = data.usage;
  const money = (v: number) => v.toLocaleString(undefined, { style: "currency", currency: "USD" });
  const credit = u.monthlyCredit ?? 10;
  const afterCredit = u.costAfterCredit ?? Math.max(0, u.estimatedCost - credit);
  const extras = [
    u.wakeRequests > 0 ? `${u.wakeRequests.toLocaleString()} ${u.wakeRequests === 1 ? "wake" : "wakes"}` : null,
    u.commandRequests > 0 ? `${u.commandRequests.toLocaleString()} command ${u.commandRequests === 1 ? "message" : "messages"}` : null,
  ].filter(Boolean);
  return (
    <Panel title="Logging cost this month">
      <div className="readouts" style={{ ["--cols" as string]: 3 }}>
        <div className="tl-readout"><span className="tl-label">Billed readings</span><span className="tl-readout__value">{u.dataRequests.toLocaleString()}</span></div>
        <div className="tl-readout"><span className="tl-label">Free status checks</span><span className="tl-readout__value">{u.freeRequests != null ? u.freeRequests.toLocaleString() : "–"}</span></div>
        <div className="tl-readout"><span className="tl-label">Billed so far</span><span className="tl-readout__value">{money(u.estimatedCost)}</span></div>
        <div className="tl-readout"><span className="tl-label">After the ${credit} credit</span><span className="tl-readout__value">{money(afterCredit)}</span></div>
        <div className="tl-readout">
          <span className="tl-label">Month at this pace</span>
          <span className="tl-readout__value">{u.projection != null ? money(u.projection) : "–"}</span>
        </div>
        <div className="tl-readout">
          <span className="tl-label">Pace after credit</span>
          <span className="tl-readout__value">{u.projectionAfterCredit != null ? money(u.projectionAfterCredit) : "–"}</span>
        </div>
      </div>
      <span className="caption">
        Tesla bills each reading of a car at $0.002, a wake at $0.02 and each signed command message at $0.001{extras.length ? ` (so far ${extras.join(" and ")})` : ""}.
        Checking whether a car is asleep or online is free, so a sleeping car costs nothing; the bill comes from readings while a car drives, charges or is kept awake (Sentry, someone inside).
        The ${credit} monthly credit is per Tesla developer account, so it covers all your cars together.
        {u.projection == null && " The pace for the month shows once there are 3 days of counts."}
      </span>
    </Panel>
  );
}

/** Changing the sign-in password (Supabase updateUser, with the current session). */
function PasswordChange() {
  const [open, setOpen] = useState(false);
  const [done, setDone] = useState(false);
  if (!open) {
    return (
      <span style={{ display: "flex", gap: "var(--space-2)", alignItems: "center", flexWrap: "wrap" }}>
        <Button variant="ghost" className="tl-btn--sm" onClick={() => { setDone(false); setOpen(true); }}>Change password</Button>
        {done && <span className="caption" role="status">Password changed.</span>}
      </span>
    );
  }
  return <SetPasswordForm inSettings submitLabel="Change password" onDone={() => { setOpen(false); setDone(true); }} cancel={() => setOpen(false)} />;
}
