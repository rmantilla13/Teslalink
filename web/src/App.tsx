import type { Session } from "@supabase/supabase-js";
import { useEffect, useState } from "react";
import { BrowserRouter, Route, Routes } from "react-router";
import { createDemoSource } from "./data/demoSource";
import { liveAvailable, LiveSource, supabase } from "./data/liveSource";
import { DataContext, type DataSource } from "./data/source";
import { Car } from "./screens/Car";
import { ChargeDetail } from "./screens/ChargeDetail";
import { Charging } from "./screens/Charging";
import { Connection } from "./screens/Connection";
import { DriveDetail } from "./screens/DriveDetail";
import { Drives } from "./screens/Drives";
import { Insights } from "./screens/Insights";
import { LiveCharge } from "./screens/LiveCharge";
import { Settings } from "./screens/Settings";
import { SignIn } from "./screens/SignIn";
import { Welcome } from "./screens/Welcome";
import { Button, Empty, PageHead, Panel } from "./ui/components";
import { Shell } from "./ui/Shell";

const MODE_KEY = "teslalink.mode";
const demoChosen = (): boolean => {
  try { return localStorage.getItem(MODE_KEY) === "demo"; } catch { return false; }
};

export function App() {
  const [demo, setDemo] = useState(demoChosen);
  const [session, setSession] = useState<Session | null | undefined>(liveAvailable ? undefined : null);
  const [signingIn, setSigningIn] = useState(false);
  const [source, setSource] = useState<DataSource | null>(null);

  // The Supabase session, kept current (the email link signs in on return).
  useEffect(() => {
    if (!liveAvailable) return;
    const auth = supabase().auth;
    void auth.getSession().then(({ data }) => setSession(data.session));
    const { data } = auth.onAuthStateChange((_event, s) => setSession(s));
    return () => data.subscription.unsubscribe();
  }, []);

  const userId = session?.user.id ?? null;
  const mode: "live" | "demo" | null = userId ? "live" : demo ? "demo" : null;

  useEffect(() => {
    if (!mode) return;
    let live = true;
    let created: DataSource | null = null;
    const make = mode === "live" ? Promise.resolve<DataSource>(new LiveSource(supabase(), userId!)) : createDemoSource();
    void make.then((s) => {
      created = s;
      if (live) setSource(s); else s.close();
    });
    return () => { live = false; created?.close(); setSource(null); };
  }, [mode, userId]);

  const chooseDemo = (on: boolean) => {
    try { if (on) localStorage.setItem(MODE_KEY, "demo"); else localStorage.removeItem(MODE_KEY); } catch { /* private mode */ }
    setDemo(on);
  };

  if (session === undefined) return null; // reading the saved session: a blink at most
  if (!mode) {
    if (signingIn) return <SignIn onBack={() => setSigningIn(false)} />;
    return <Welcome onDemo={() => chooseDemo(true)} liveAvailable={liveAvailable} onSignIn={() => setSigningIn(true)} />;
  }
  if (!source) {
    return <div className="empty" style={{ minHeight: "100dvh", justifyContent: "center" }}><span className="caption">{mode === "demo" ? "Building the demo car's history…" : "Loading your cars…"}</span></div>;
  }

  const connection = source.mode === "live" ? <Connection /> : (
    <Panel title="Demo mode">
      <span className="caption">The demo car and its history live only in this browser and are rebuilt each time you open the demo.</span>
      <div><Button variant="secondary" onClick={() => chooseDemo(false)}>Leave demo</Button></div>
    </Panel>
  );

  return (
    <DataContext.Provider value={source}>
      <BrowserRouter>
        <Routes>
          <Route element={<Shell demo={source.mode === "demo"} />}>
            <Route index element={<Car />} />
            <Route path="drives" element={<Drives />} />
            <Route path="drives/:id" element={<DriveDetail />} />
            <Route path="charging" element={<Charging />} />
            <Route path="charging/live" element={<LiveCharge />} />
            <Route path="charging/:id" element={<ChargeDetail />} />
            <Route path="insights" element={<Insights />} />
            <Route path="settings" element={<Settings connection={connection} />} />
            <Route path="*" element={<div className="page"><PageHead title="Not found" /><Panel><Empty title="There's nothing at this address">Use the sections to find your way.</Empty></Panel></div>} />
          </Route>
        </Routes>
      </BrowserRouter>
    </DataContext.Provider>
  );
}
