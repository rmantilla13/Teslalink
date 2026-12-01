// What the screens read: the live source (liveSource.ts) reads what the server logged, from
// Supabase, scoped to the signed-in user by row-level security. The interface keeps the screens
// independent of where the data comes from.

import { createContext, useCallback, useContext, useEffect, useState } from "react";
import type {
  ChargeSample, ChargeSession, Drive, Geofence, Millis, Position, RecordID, StateRecord, Vehicle, VehicleSnapshot,
} from "../core/models";
import type { StateGlyph } from "../ui/Glyph";

/** The car's state in words people use; maps onto the state chip. */
export type CarState = Extract<StateGlyph, "driving" | "charging" | "online" | "asleep" | "suspended" | "offline" | "updating">;

export interface CarStatus {
  vin: string;
  state: CarState;
  /** The latest full snapshot (battery, location, climate...). null until the car has reported. */
  snapshot: VehicleSnapshot | null;
  /** When the server last heard from the car. */
  updatedAt: Millis | null;
  /** Why the car isn't being left to sleep (sentry, climate, user present...), if anything. */
  sleepBlocker?: string | null;
  /** When the server reads the car next, and why the last reading failed, if it did. */
  nextPollAt?: Millis | null;
  pollError?: string | null;
  /** Whether the server logs this car (paused in Settings, or its account disconnected). */
  logging?: boolean;
  /** When TeslaLink started logging this car. */
  since?: Millis | null;
  /** The car's street address (OpenStreetMap) and the point it was looked up for, which can lag
   *  behind the car: check it's near the latest position before calling it the car's place. */
  place?: { address: string; lat: number; lon: number } | null;
}

export interface RangeQuery {
  from?: Millis;
  to?: Millis;
  limit?: number;
}

export interface DataSource {
  vehicles(): Promise<Vehicle[]>;
  status(vin: string): Promise<CarStatus>;
  drives(vin: string, q?: RangeQuery): Promise<Drive[]>;
  drive(id: RecordID): Promise<Drive | null>;
  positions(driveID: RecordID): Promise<Position[]>;
  charges(vin: string, q?: RangeQuery): Promise<ChargeSession[]>;
  charge(id: RecordID): Promise<ChargeSession | null>;
  samples(sessionID: RecordID): Promise<ChargeSample[]>;
  /** States that overlap the range (one that began before `from` but ran into it counts). */
  states(vin: string, q?: RangeQuery): Promise<StateRecord[]>;
  /** The owner's IANA time zone from their settings: the one the server prices time-of-use
   *  tariffs in. null when there are no settings yet. */
  timeZone(): Promise<string | null>;
  geofences(): Promise<Geofence[]>;
  saveGeofence(g: Geofence): Promise<Geofence>;
  deleteGeofence(id: RecordID): Promise<void>;
  exportJSON(): Promise<string>;
  /** Called whenever new data lands (a poll, an edit). Returns an unsubscribe function. */
  subscribe(listener: () => void): () => void;
  /** Forgets what's cached and tells the screens to load again (after Refresh now). */
  reload(): void;
  /** Stops timers and subscriptions. */
  close(): void;
}

export const DataContext = createContext<DataSource | null>(null);

export function useSource(): DataSource {
  const s = useContext(DataContext);
  if (!s) throw new Error("useSource outside a DataContext provider");
  return s;
}

/** Bumps whenever the source reports new data, so screens reload. */
export function useDataVersion(): number {
  const source = useSource();
  const [version, setVersion] = useState(0);
  useEffect(() => source.subscribe(() => setVersion((v) => v + 1)), [source]);
  return version;
}

/** Loads `load()` and reloads it when new data lands or `deps` change. Keeps the last value while
 *  reloading, so live screens don't flicker. */
export function useLoad<T>(load: (s: DataSource) => Promise<T>, deps: unknown[]): { data: T | undefined; error: Error | null; loading: boolean } {
  const source = useSource();
  const version = useDataVersion();
  const [state, setState] = useState<{ data: T | undefined; error: Error | null; loading: boolean }>({ data: undefined, error: null, loading: true });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const run = useCallback(load, deps);
  useEffect(() => {
    let live = true;
    run(source).then(
      (data) => { if (live) setState({ data, error: null, loading: false }); },
      (error: unknown) => { if (live) setState((s) => ({ ...s, error: error instanceof Error ? error : new Error(String(error)), loading: false })); },
    );
    return () => { live = false; };
  }, [source, run, version]);
  return state;
}
