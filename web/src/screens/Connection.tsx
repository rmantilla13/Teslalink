// Settings' server side: the server's setup, Tesla accounts and which cars are logged, what logging
// costs, and who's signed in.

import { useCallback, useEffect, useState } from "react";
import { api, ApiError, type AccountsResponse, type PartnerRegion, type SetupResponse, type TeslaRegion } from "../data/api";
import { supabase } from "../data/liveSource";
import { Button, Empty, Notice, Panel, Segmented, StateChip, type Tone } from "../ui/components";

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
  const notice = new URLSearchParams(location.search).get("tesla");

  const load = useCallback(() => api.accounts().then((d) => {
    setData(d);
    // Time-of-use prices are in local time and the server runs in UTC: keep it told where you are.
    const here = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (here && d.timeZone !== here) void api.saveSettings({ timeZone: here }).catch(() => {});
  }, (e: Error) => setError(e.message)), []);
  useEffect(() => { void load(); }, [load]);

  const connect = async (reconnectId?: string, r = region) => {
    setBusy(true);
    setError(null);
    try {
      const { url } = await api.connect(r, reconnectId);
      location.assign(url);
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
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
          <Empty glyph="link" title="No Tesla account linked">Link one to start logging its cars. TeslaLink only reads data; it never unlocks, starts or wakes a car.</Empty>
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
                  <span style={{ display: "flex", gap: "var(--space-2)", marginTop: 6, flexWrap: "wrap" }}>
                    {a.status === "needs_reconnect"
                      ? <Button onClick={() => void connect(a.id, a.region)} disabled={busy}>Reconnect</Button>
                      : <Button variant="secondary" onClick={() => void checkForCars(a.id)} disabled={busy}>Check for cars</Button>}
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

function Costs({ data }: { data: AccountsResponse }) {
  const u = data.usage;
  const money = (v: number) => v.toLocaleString(undefined, { style: "currency", currency: "USD" });
  return (
    <Panel title="Logging cost this month">
      <div className="readouts" style={{ ["--cols" as string]: 3 }}>
        <div className="tl-readout"><span className="tl-label">Requests</span><span className="tl-readout__value">{u.dataRequests.toLocaleString()}</span></div>
        <div className="tl-readout"><span className="tl-label">So far</span><span className="tl-readout__value">{money(u.estimatedCost)}</span></div>
        <div className="tl-readout"><span className="tl-label">Month at this pace</span><span className="tl-readout__value">{money(u.projectedCost)}</span></div>
      </div>
      <span className="caption">
        Tesla bills its API per request ($0.002 for each reading, $0.02 for a wake) and gives every developer account a $10 monthly credit.
        TeslaLink never wakes your car, reads it often only while it drives or charges, and lets it sleep otherwise.
      </span>
    </Panel>
  );
}
