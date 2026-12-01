// Port of Engine/VehicleStateMachine.swift: a pure, deterministic state machine that decides when
// to poll and when to leave the car alone so it can sleep. It never does I/O: feed it events,
// apply the effects it returns, schedule the next request from `nextPoll`.
//
// Unlike the Swift struct, all of its memory is one plain object (`MachineState`), because on the
// server every cron run rebuilds the machine from a checkpoint stored in the database.

import { anyDoorOpen, anyTrunkOpen, chargingIsActive, hasPosition, snapshotIsMoving, type Millis, type OnlineState, type StateKind, type VehicleSnapshot } from "./models.js";

/** Tunables. Defaults suit the Fleet API, which bills per request. Intervals are in seconds. */
export interface LoggerSettings {
  /** Idle time (online, parked, not charging) before we stop asking for vehicle_data so the car
   *  can fall asleep. Asking for vehicle_data keeps it awake. */
  idleMinutesBeforeSuspend: number;
  /** How long to stay hands-off (state checks only) once suspended. */
  suspendMinutes: number;
  /** Only let the car sleep if it's locked. */
  requireLockedToSleep: boolean;
  /** A drive survives the car going offline this long (tunnels, parking garages). */
  offlineDriveToleranceMinutes: number;
  /** Snapshots further apart than this while not driving are reconciled (missed drives). */
  gapReconcileMinutes: number;
  /** While parked, store a position at most this often. */
  parkedPositionIntervalMinutes: number;
  drivingInterval: number;
  chargingInterval: number;
  onlineInterval: number;
  blockedSleepInterval: number;
  statusInterval: number;
  asleepInterval: number;
  retryInterval: number;
}

export const DEFAULT_SETTINGS: LoggerSettings = {
  idleMinutesBeforeSuspend: 15,
  suspendMinutes: 21,
  requireLockedToSleep: false,
  offlineDriveToleranceMinutes: 15,
  gapReconcileMinutes: 10,
  parkedPositionIntervalMinutes: 5,
  drivingInterval: 10,
  chargingInterval: 60,
  onlineInterval: 60,
  blockedSleepInterval: 120,
  statusInterval: 60,
  asleepInterval: 120,
  retryInterval: 30,
};

export type LoggerState =
  | { tag: "start" }
  | { tag: "online" }
  | { tag: "driving" }
  | { tag: "charging" }
  | { tag: "updating"; version: string }
  /** Online but deliberately left alone so it can sleep. */
  | { tag: "suspended"; since: Millis }
  | { tag: "asleep" }
  | { tag: "offline"; since: Millis };

export function stateKind(s: LoggerState): StateKind | null {
  return s.tag === "start" ? null : s.tag;
}

export const STATE_LABEL: Record<LoggerState["tag"], string> = {
  start: "Connecting", online: "Online", driving: "Driving", charging: "Charging", updating: "Updating",
  suspended: "Letting car sleep", asleep: "Asleep", offline: "Offline",
};

export type LoggerEvent =
  /** Full data from vehicle_data (this keeps the car awake). */
  | { kind: "vehicleData"; snapshot: VehicleSnapshot }
  /** Connectivity from the vehicle endpoint (doesn't wake the car). */
  | { kind: "status"; state: OnlineState; at: Millis }
  /** Someone is looking at the car right now: stop letting it sleep. */
  | { kind: "userActive"; at: Millis }
  | { kind: "fetchFailed"; at: Millis };

export type PollRequest = "vehicleData" | "statusOnly";
export interface PollPlan { request: PollRequest; /** seconds */ after: number }

/** Where a drive first seen already moving began: the last reading before it, when the car can
 *  be shown to have stayed parked until shortly before (see foldWindowMs). */
export interface DriveOrigin {
  /** The last reading before the drive: its place and odometer are the drive's start. */
  snapshot: VehicleSnapshot;
  /** Estimated departure: the distance missed, at 40 km/h, back from the first moving reading,
   *  but never before the car was last known to be parked. */
  estStart: Millis;
  /** The origin's battery and range still describe the start: it's under an hour old and
   *  nothing was charged since. Otherwise the start values are extrapolated from the drive. */
  fresh: boolean;
}

/** Side effects for the logger to apply to storage. */
export type LoggerEffect =
  | { kind: "stateChanged"; state: StateKind; at: Millis }
  | { kind: "startDrive"; snapshot: VehicleSnapshot; origin?: DriveOrigin | null }
  | { kind: "recordDrivePosition"; snapshot: VehicleSnapshot }
  | { kind: "finishDrive"; at: Millis }
  | { kind: "startCharge"; snapshot: VehicleSnapshot }
  | { kind: "recordChargeSample"; snapshot: VehicleSnapshot }
  | { kind: "finishCharge"; at: Millis }
  | { kind: "startUpdate"; version: string; at: Millis }
  | { kind: "finishUpdate"; at: Millis }
  | { kind: "recordParkedPosition"; snapshot: VehicleSnapshot }
  /** Two readings straddle time the logger didn't see. `windowStart` is when the car was last
   *  known to be parked at `from` (it can be later than `from`, see lastNotOnlineAt).
   *  `foldedAt` is set when the drive in the gap was folded into the drive starting at `to`: then
   *  only a charge is looked for, ending before that drive's estimated start. */
  | { kind: "reconcileGap"; from: VehicleSnapshot; to: VehicleSnapshot; windowStart?: Millis | null; foldedAt?: Millis | null };

// There's no "drawing power" blocker on purpose: a car right after a drive reports some power
// (cabin and battery conditioning winding down), and treating that as a reason to stay awake kept
// asking for vehicle_data every 15 minutes, which kept the car awake and hid short trips.
export type SleepBlocker = "userPresent" | "preconditioning" | "dogMode" | "sentryMode" | "downloadingUpdate" | "doorsOpen" | "trunkOpen" | "unlocked";
export const SLEEP_BLOCKER_LABEL: Record<SleepBlocker, string> = {
  userPresent: "Someone is in the car", preconditioning: "Preconditioning", dogMode: "Dog mode", sentryMode: "Sentry mode",
  downloadingUpdate: "Downloading update", doorsOpen: "A door is open", trunkOpen: "A trunk is open", unlocked: "Car is unlocked",
};
const isSleepBlocker = (x: unknown): x is SleepBlocker => typeof x === "string" && Object.hasOwn(SLEEP_BLOCKER_LABEL, x);

/** Everything the machine remembers between events: serializable, restored on every cron run. */
export interface MachineState {
  state: LoggerState;
  nextPoll: PollPlan;
  lastSnapshot: VehicleSnapshot | null;
  lastUsed: Millis | null;
  sleepBlocker: SleepBlocker | null;
  lastParkedPosition: Millis | null;
  updateVersion: string | null;
  /** The last status check that found the car asleep or offline (outside a drive). Taken as proof
   *  the car was parked then: both cars logged so far report "offline", not "asleep", when they
   *  sleep at home overnight, so offline has to count too. A car that's really driving through a
   *  dead zone is "driving" here, and those checks don't count. Optional: older checkpoints
   *  don't have it (missing means null). */
  lastNotOnlineAt?: Millis | null;
  /** When the current state's record began (the last stateChanged). A drive found already moving
   *  is stamped "driving" from its estimated departure, but never before this, or the record it
   *  closes would end before it began: a status check can move a suspended car to online after
   *  the reading the drive folds back to. Optional: older checkpoints don't have it. */
  stateSince?: Millis | null;
}

export const initialMachineState = (): MachineState => ({
  state: { tag: "start" }, nextPoll: { request: "statusOnly", after: 0 }, lastSnapshot: null, lastUsed: null,
  sleepBlocker: null, lastParkedPosition: null, updateVersion: null, lastNotOnlineAt: null, stateSince: null,
});

/** The estimated speed of the part of a drive nobody saw: town driving, so a drive found moving
 *  just after a reading is given a start close to that reading. */
export const UNSEEN_DRIVE_KMH = 40;
/** Odometer movement below this between two readings is rounding, not a drive. */
const FOLD_MIN_KM = 0.05;
/** A start reading older than this is too stale to stand for the drive's start battery. */
const FRESH_ORIGIN_MS = 60 * 60_000;
/** A parked reading that comes this long after the last moving one arrived late: the drive ended
 *  earlier than the reading. */
const LATE_PARK_MS = 5 * 60_000;

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
const hoursToMs = (h: number) => h * 3_600_000;

/** How long after the car was last known parked a drive found already moving still counts as
 *  starting from there. It's the longest the logger can leave a parked car unread (the sleep-check
 *  interval, the blocked-sleep interval, or the hands-off window plus a status check), plus ten
 *  minutes of driving. Beyond it (the poller was down, say) the car could have been anywhere,
 *  so the gap becomes an inferred drive instead. */
export function foldWindowMs(s: LoggerSettings): number {
  return Math.max(s.asleepInterval, s.blockedSleepInterval, s.suspendMinutes * 60 + s.statusInterval) * 1000 + 10 * 60_000;
}

export function sleepBlockerFor(s: VehicleSnapshot, settings: LoggerSettings): SleepBlocker | null {
  if (s.isUserPresent === true) return "userPresent";
  if (s.isPreconditioning === true) return "preconditioning";
  if (s.climateKeeperMode === "dog") return "dogMode";
  if (s.sentryMode === true) return "sentryMode";
  if (s.softwareUpdateStatus === "downloading" && (s.softwareUpdateDownloadPercent ?? 0) < 100) return "downloadingUpdate";
  if (anyDoorOpen(s.doorsOpen)) return "doorsOpen";
  if (anyTrunkOpen(s.doorsOpen)) return "trunkOpen";
  if (settings.requireLockedToSleep && s.locked === false) return "unlocked";
  return null;
}

export class VehicleStateMachine {
  m: MachineState;
  settings: LoggerSettings;

  constructor(settings: LoggerSettings = DEFAULT_SETTINGS, restoring?: MachineState | null) {
    this.settings = settings;
    this.m = restoring ? structuredClone(restoring) : initialMachineState();
    // Checkpoints written by older versions: fill in what they lack, and drop a blocker this
    // version no longer has (its label would be missing).
    this.m.lastNotOnlineAt ??= null;
    this.m.stateSince ??= null;
    if (this.m.sleepBlocker != null && !isSleepBlocker(this.m.sleepBlocker)) this.m.sleepBlocker = null;
  }

  get state(): LoggerState { return this.m.state; }
  get nextPoll(): PollPlan { return this.m.nextPoll; }
  get lastSnapshot(): VehicleSnapshot | null { return this.m.lastSnapshot; }
  get lastUsed(): Millis | null { return this.m.lastUsed; }
  get sleepBlocker(): SleepBlocker | null { return this.m.sleepBlocker; }

  handle(event: LoggerEvent): LoggerEffect[] {
    switch (event.kind) {
      case "vehicleData": return this.handleData(event.snapshot);
      case "status": return this.handleStatus(event.state, event.at);
      case "userActive": return this.handleUserActive(event.at);
      case "fetchFailed":
        this.m.nextPoll = { request: this.m.nextPoll.request, after: this.settings.retryInterval };
        return [];
    }
  }

  // MARK: Status (non-waking)

  private handleStatus(status: OnlineState, now: Millis): LoggerEffect[] {
    const fx = this.handleStatusInner(status, now);
    if (status !== "online" && this.m.state.tag !== "driving") this.m.lastNotOnlineAt = now;
    return fx;
  }

  private handleStatusInner(status: OnlineState, now: Millis): LoggerEffect[] {
    const fx: LoggerEffect[] = [];
    const st = this.m.state;
    const plan = (request: PollRequest, after: number) => { this.m.nextPoll = { request, after }; };

    if (status === "online") {
      if (st.tag === "suspended") {
        if (now - st.since >= this.settings.suspendMinutes * 60_000) {
          // Still awake after the hands-off window: something keeps it up. Look again. lastUsed is
          // deliberately left alone, so an idle car is suspended again right away.
          fx.push(...this.transition({ tag: "online" }, now));
          plan("vehicleData", 0);
        } else {
          plan("statusOnly", this.settings.statusInterval);
        }
      } else {
        // The car woke up (someone is using it, or it's about to charge): look closer.
        plan("vehicleData", 0);
      }
    } else if (status === "asleep") {
      if (st.tag === "asleep") {
        plan("statusOnly", this.settings.asleepInterval);
      } else {
        // A car can't fall asleep mid-drive: a drive still open ended where it was last seen.
        const at = st.tag === "driving" ? Math.min(now, this.m.lastSnapshot?.timestamp ?? now) : now;
        fx.push(...this.closeOpenActivities(at), ...this.transition({ tag: "asleep" }, at));
        plan("statusOnly", this.settings.asleepInterval);
      }
    } else {
      if (st.tag === "driving") {
        // Dead zones happen: keep the drive open until the tolerance runs out.
        const lastSeen = this.m.lastSnapshot?.timestamp ?? now;
        if (now - lastSeen > this.settings.offlineDriveToleranceMinutes * 60_000) {
          fx.push(...this.closeOpenActivities(lastSeen), ...this.transition({ tag: "offline", since: lastSeen }, lastSeen));
          plan("statusOnly", this.settings.asleepInterval);
        } else {
          plan("statusOnly", this.settings.retryInterval);
        }
      } else if (st.tag === "offline") {
        plan("statusOnly", this.settings.asleepInterval);
      } else {
        fx.push(...this.closeOpenActivities(now), ...this.transition({ tag: "offline", since: now }, now));
        plan("statusOnly", this.settings.asleepInterval);
      }
    }
    return fx;
  }

  private handleUserActive(now: Millis): LoggerEffect[] {
    this.m.lastUsed = now;
    if (this.m.state.tag === "suspended") {
      this.m.state = { tag: "online" };
      this.m.stateSince = now;
      this.m.nextPoll = { request: "vehicleData", after: 0 };
      return [{ kind: "stateChanged", state: "online", at: now }];
    }
    return [];
  }

  // MARK: Full data

  private handleData(s: VehicleSnapshot): LoggerEffect[] {
    try {
      return this.handleDataInner(s);
    } finally {
      this.m.lastSnapshot = s;
    }
  }

  private handleDataInner(s: VehicleSnapshot): LoggerEffect[] {
    const fx: LoggerEffect[] = [];
    const now = s.timestamp;
    const settings = this.settings;
    const prev = this.m.lastSnapshot;
    const moving = snapshotIsMoving(s);
    const wasDriving = this.m.state.tag === "driving";
    // Found already moving: the drive began after the last reading, so it starts there (whatever
    // the gap), not at this reading.
    const origin = moving && !wasDriving && prev ? this.originFor(prev, s) : null;

    if (prev && !wasDriving && now - prev.timestamp >= settings.gapReconcileMinutes * 60_000) {
      fx.push({ kind: "reconcileGap", from: prev, to: s, windowStart: this.parkedUntil(prev), foldedAt: origin?.estStart ?? null });
    }

    // 1. A software update installing
    if (s.softwareUpdateStatus === "installing") {
      const version = s.softwareVersion ?? "unknown";
      if (this.m.state.tag !== "updating") {
        fx.push(...this.closeOpenActivities(now), { kind: "startUpdate", version, at: now });
        this.m.updateVersion = version;
        fx.push(...this.transition({ tag: "updating", version }, now));
      }
      this.m.nextPoll = { request: "vehicleData", after: settings.onlineInterval };
      return fx;
    }
    if (this.m.state.tag === "updating") {
      fx.push({ kind: "finishUpdate", at: now });
      this.m.updateVersion = null;
      fx.push(...this.transition({ tag: "online" }, now));
    }

    // 2. Driving
    if (moving) {
      if (this.m.state.tag !== "driving") {
        // Driving from the estimated departure, like the drive itself (drive ends likewise use the
        // estimated arrival), but not before the state being left began. An old checkpoint that
        // doesn't know when that was keeps the reading's own time.
        const since = this.m.stateSince;
        const drivingFrom = origin ? (since != null ? Math.max(origin.estStart, since) : now) : now;
        fx.push(...this.closeOpenActivities(origin?.estStart ?? now), { kind: "startDrive", snapshot: s, origin }, ...this.transition({ tag: "driving" }, drivingFrom));
      }
      fx.push({ kind: "recordDrivePosition", snapshot: s });
      this.m.lastUsed = now;
      this.m.nextPoll = { request: "vehicleData", after: settings.drivingInterval };
      return fx;
    }
    if (this.m.state.tag === "driving") {
      const at = this.arrivedAt(prev, s);
      // The parked reading is the drive's last position (it has the final odometer), even when the
      // drive is judged to have ended before it.
      fx.push({ kind: "recordDrivePosition", snapshot: s }, { kind: "finishDrive", at }, ...this.transition({ tag: "online" }, at));
      this.m.lastUsed = now;
      // ...and so it isn't stored a second time as a parked position below.
      this.m.lastParkedPosition = now;
    }

    // 3. Charging
    if (chargingIsActive(s.chargingState)) {
      if (this.m.state.tag !== "charging") {
        fx.push(...this.closeOpenActivities(now), { kind: "startCharge", snapshot: s }, ...this.transition({ tag: "charging" }, now));
      }
      fx.push({ kind: "recordChargeSample", snapshot: s });
      this.m.lastUsed = now;
      this.m.nextPoll = { request: "vehicleData", after: settings.chargingInterval };
      return fx;
    }
    if (this.m.state.tag === "charging") {
      fx.push({ kind: "recordChargeSample", snapshot: s }, { kind: "finishCharge", at: now }, ...this.transition({ tag: "online" }, now));
      this.m.lastUsed = now;
    }

    // 4. Online and idle: decide whether to let it sleep.
    const st = this.m.state;
    if (st.tag === "suspended") {
      // Data arrived while suspended (someone forced a refresh). Stay suspended.
      this.m.nextPoll = { request: "statusOnly", after: settings.statusInterval };
      return fx;
    }
    if (st.tag !== "online") {
      fx.push(...this.transition({ tag: "online" }, now));
      this.m.lastUsed = this.m.lastUsed ?? now;
    }

    const lastParked = this.m.lastParkedPosition;
    if ((lastParked == null || now - lastParked >= settings.parkedPositionIntervalMinutes * 60_000) && hasPosition(s)) {
      fx.push({ kind: "recordParkedPosition", snapshot: s });
      this.m.lastParkedPosition = now;
    }

    const blocker = sleepBlockerFor(s, settings);
    this.m.sleepBlocker = blocker;
    if (blocker) {
      this.m.lastUsed = now;
      this.m.nextPoll = { request: "vehicleData", after: blocker === "userPresent" ? settings.onlineInterval : settings.blockedSleepInterval };
      return fx;
    }

    const idle = now - (this.m.lastUsed ?? now);
    if (idle >= settings.idleMinutesBeforeSuspend * 60_000) {
      fx.push(...this.transition({ tag: "suspended", since: now }, now));
      this.m.nextPoll = { request: "statusOnly", after: settings.statusInterval };
    } else {
      this.m.nextPoll = { request: "vehicleData", after: settings.onlineInterval };
    }
    return fx;
  }

  // MARK: Helpers

  /** The last moment the car is known to have been parked where `prev` saw it: `prev` itself, or
   *  a later status check that found it asleep or offline. */
  private parkedUntil(prev: VehicleSnapshot): Millis {
    const n = this.m.lastNotOnlineAt;
    return n != null && n >= prev.timestamp ? n : prev.timestamp;
  }

  /** Where a drive found already moving at `s` began, when the car was shown to be parked at
   *  `prev` recently enough (foldWindowMs) for nothing else to have happened in between. */
  private originFor(prev: VehicleSnapshot, s: VehicleSnapshot): DriveOrigin | null {
    if (prev.odometerKm == null || s.odometerKm == null) return null;
    const gapKm = s.odometerKm - prev.odometerKm;
    if (gapKm < FOLD_MIN_KM) return null;
    const proof = this.parkedUntil(prev);
    if (s.timestamp - proof > foldWindowMs(this.settings)) return null;
    const estStart = clamp(s.timestamp - hoursToMs(gapKm / UNSEEN_DRIVE_KMH), proof, s.timestamp);
    const charged = (s.batteryLevel != null && prev.batteryLevel != null && s.batteryLevel > prev.batteryLevel + 1) ||
      (s.ratedRangeKm != null && prev.ratedRangeKm != null && s.ratedRangeKm > prev.ratedRangeKm + 3);
    return { snapshot: prev, estStart, fresh: s.timestamp - prev.timestamp <= FRESH_ORIGIN_MS && !charged };
  }

  /** When a drive whose last moving reading was `prev` ended, judging by the parked reading `s`.
   *  A parked reading that came late (more than 5 minutes after) gets an arrival time from the
   *  distance still covered, at the same 40 km/h, instead of its own time. */
  private arrivedAt(prev: VehicleSnapshot | null, s: VehicleSnapshot): Millis {
    if (!prev || s.timestamp - prev.timestamp <= LATE_PARK_MS) return s.timestamp;
    const km = prev.odometerKm != null && s.odometerKm != null ? Math.max(0, s.odometerKm - prev.odometerKm) : 0;
    return clamp(prev.timestamp + hoursToMs(km / UNSEEN_DRIVE_KMH), prev.timestamp, s.timestamp);
  }

  private closeOpenActivities(at: Millis): LoggerEffect[] {
    switch (this.m.state.tag) {
      case "driving": return [{ kind: "finishDrive", at }];
      case "charging": return [{ kind: "finishCharge", at }];
      case "updating": return [{ kind: "finishUpdate", at }];
      default: return [];
    }
  }

  private transition(next: LoggerState, at: Millis): LoggerEffect[] {
    const oldKind = stateKind(this.m.state);
    this.m.state = next;
    const k = stateKind(next);
    if (k == null || k === oldKind) return [];
    this.m.stateSince = at;
    return [{ kind: "stateChanged", state: k, at }];
  }
}
