import type { Session } from "@supabase/supabase-js";
import { useEffect, useState } from "react";
import { BrowserRouter, Route, Routes } from "react-router";
import { readLinkError } from "./data/authLink";
import { liveAvailable, LiveSource, supabase } from "./data/liveSource";
import { DataContext, type DataSource } from "./data/source";
import { Car } from "./screens/Car";
import { ChargeDetail } from "./screens/ChargeDetail";
import { Charging } from "./screens/Charging";
import { DriveDetail } from "./screens/DriveDetail";
import { Drives } from "./screens/Drives";
import { Insights } from "./screens/Insights";
import { LiveCharge } from "./screens/LiveCharge";
import { Privacy } from "./screens/Privacy";
import { Settings } from "./screens/Settings";
import { Welcome } from "./screens/Welcome";
import { Empty, PageHead, Panel } from "./ui/components";
import { Shell } from "./ui/Shell";

// Read before the Supabase client starts (it starts on first use, below): an email link (to set a
// new password) that didn't work comes back with its error in the address, which the client would
// leave unexplained.
const linkError = (() => {
  try {
    localStorage.removeItem("teslalink.mode"); // left by the demo this site used to have
  } catch { /* private mode */ }
  const found = readLinkError(location.href);
  if (!found) return null;
  history.replaceState(history.state, "", found.cleanURL);
  return found.message;
})();

export function App() {
  const [session, setSession] = useState<Session | null | undefined>(liveAvailable ? undefined : null);
  const [source, setSource] = useState<DataSource | null>(null);
  // Opened from a "set a new password" link: signed in, but asked for the new password first.
  const [recovering, setRecovering] = useState(false);

  // The Supabase session, kept current (a password link signs in when it opens the site).
  useEffect(() => {
    if (!liveAvailable) return;
    const auth = supabase().auth;
    void auth.getSession().then(({ data }) => setSession(data.session));
    const { data } = auth.onAuthStateChange((event, s) => {
      if (event === "PASSWORD_RECOVERY") setRecovering(true);
      if (event === "SIGNED_OUT") setRecovering(false);
      setSession(s);
    });
    return () => data.subscription.unsubscribe();
  }, []);

  const userId = session?.user.id ?? null;
  useEffect(() => {
    if (!userId) return;
    const s = new LiveSource(supabase(), userId);
    setSource(s);
    return () => { s.close(); setSource(null); };
  }, [userId]);

  // The privacy policy is public: the app and App Store Connect link to it.
  if (location.pathname === "/privacy") return <Privacy />;
  if (session === undefined) return null; // reading the saved session: a blink at most
  if (!userId) return <Welcome linkError={linkError} />;
  if (recovering) return <Welcome linkError={null} setPassword={{ email: session?.user.email ?? null, onDone: () => setRecovering(false) }} />;
  if (!source) return null;

  return (
    <DataContext.Provider value={source}>
      <BrowserRouter>
        <Routes>
          <Route element={<Shell />}>
            <Route index element={<Car />} />
            <Route path="drives" element={<Drives />} />
            <Route path="drives/:id" element={<DriveDetail />} />
            <Route path="charging" element={<Charging />} />
            <Route path="charging/live" element={<LiveCharge />} />
            <Route path="charging/:id" element={<ChargeDetail />} />
            <Route path="insights" element={<Insights />} />
            <Route path="settings" element={<Settings email={session?.user.email ?? null} />} />
            <Route path="*" element={<div className="page"><PageHead title="Not found" /><Panel><Empty title="There's nothing at this address">Use the sections to find your way.</Empty></Panel></div>} />
          </Route>
        </Routes>
      </BrowserRouter>
    </DataContext.Provider>
  );
}
