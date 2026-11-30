// The demo: a month of generated history plus a car charging at home right now, all run by the
// core logic in the browser. Nothing leaves the page.

import { DEMO_VIN, DemoCar, seedDemo } from "../core/demo";
import { VehicleLogger } from "../core/logger";
import type { Geofence, RecordID } from "../core/models";
import { SLEEP_BLOCKER_LABEL } from "../core/stateMachine";
import { MemoryLogStore } from "../core/store";
import { carState } from "./liveSource";
import type { CarStatus, DataSource, RangeQuery } from "./source";

/** The live charge started this long before the demo opened, so its curve has some history. */
const CHARGING_FOR_MS = 35 * 60_000;
const TICK_MS = 5_000;

export async function createDemoSource(): Promise<DataSource> {
  const store = new MemoryLogStore();
  const now = Date.now();
  await seedDemo(store, { days: 45, now });
  // Real time (speedup 1), unlike the Swift demo's one-minute-per-second, so wall energy and
  // charging power stay consistent and the session lasts as long as a real one.
  const started = now - CHARGING_FOR_MS;
  const car = await DemoCar.open(store, { now: started, speedup: 1 });
  const logger = await VehicleLogger.open({ vin: DEMO_VIN, source: car, store });
  // Replay the last 35 minutes through the real logger, one poll a minute.
  for (let t = started; t <= now; t += 60_000) await logger.poll(t, true);
  return new DemoSource(store, logger);
}

class DemoSource implements DataSource {
  readonly mode = "demo" as const;
  private listeners = new Set<() => void>();
  private timer: ReturnType<typeof setInterval>;
  private busy = false;

  constructor(private readonly store: MemoryLogStore, private readonly logger: VehicleLogger) {
    this.timer = setInterval(() => void this.tick(), TICK_MS);
  }

  private async tick() {
    if (this.busy || Date.now() < this.logger.dueAt) return;
    this.busy = true;
    try {
      await this.logger.poll(Date.now());
      this.notify();
    } finally {
      this.busy = false;
    }
  }

  private notify() { this.listeners.forEach((l) => l()); }

  vehicles() { return this.store.vehicles(); }

  async status(vin: string): Promise<CarStatus> {
    const state = vin === DEMO_VIN ? this.logger.state : { tag: "offline" as const };
    const blocker = this.logger.sleepBlocker;
    return {
      vin, state: carState(state.tag === "start" ? "online" : state.tag),
      snapshot: this.logger.latest, updatedAt: this.logger.latest?.timestamp ?? null,
      sleepBlocker: blocker ? SLEEP_BLOCKER_LABEL[blocker].toLowerCase() : null,
    };
  }

  drives(vin: string, q: RangeQuery = {}) { return this.store.drives(vin, q); }
  drive(id: RecordID) { return this.store.drive(id); }
  positions(driveID: RecordID) { return this.store.positions(driveID); }
  charges(vin: string, q: RangeQuery = {}) { return this.store.charges(vin, q); }
  charge(id: RecordID) { return this.store.charge(id); }
  samples(sessionID: RecordID) { return this.store.samples(sessionID); }
  states(vin: string, q: RangeQuery = {}) { return this.store.states(vin, q); }
  geofences() { return this.store.geofences(); }
  async saveGeofence(g: Geofence) { const saved = await this.store.saveGeofence(g); this.notify(); return saved; }
  async deleteGeofence(id: RecordID) { await this.store.deleteGeofence(id); this.notify(); }
  exportJSON() { return this.store.exportJSON(); }

  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  close() {
    clearInterval(this.timer);
    this.listeners.clear();
  }
}
