import { useEffect, useState } from "react";

/** The current time, updated every `ms`, so "updated 3 min ago" keeps counting between data loads. */
export function useNow(ms: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}
