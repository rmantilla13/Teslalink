// The Wake button: wakes a sleeping car so it reports again (and takes commands). Used in the Car
// screen's header and by Controls when a command finds the car asleep.

import { useState } from "react";
import { api } from "../data/api";
import { useSource } from "../data/source";
import { Button } from "../ui/components";

/** Wakes a sleeping car so it reports again (its next reading follows within a minute). Asks
 *  first: Tesla bills each wake, and an awake car uses a little battery until it sleeps again. */
export function WakeButton({ vin, name }: { vin: string; name: string }) {
  const source = useSource();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const wake = async () => {
    if (!confirm(`Wake ${name}? Tesla bills each wake (about $0.02), and the car uses a little battery while it's awake. It falls asleep again on its own.`)) return;
    setBusy(true);
    setNote(null);
    try {
      const r = await api.wakeCar(vin);
      setNote(!r.scheduled ? "Woken. TeslaLink is reading the car right now; it shows here with the next reading"
        : r.state === "online" ? "Awake: the next reading comes within a minute or two"
        : "Waking: it takes up to 30 seconds; the next reading comes within a minute or two");
      source.reload();
    } catch (e) {
      setNote((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      {note && <span className="caption" role="status">{note}</span>}
      <Button variant="secondary" className="tl-btn--sm" icon="power" onClick={() => void wake()} disabled={busy}
        title="Wake the car so it reports again. Tesla bills each wake (about $0.02).">
        {busy ? "Waking…" : "Wake"}
      </Button>
    </>
  );
}
