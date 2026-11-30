// Port of Engine/VehicleStateMachine.swift: a pure, deterministic state machine that decides when
// to poll and when to leave the car alone so it can sleep. It never does I/O: feed it events,
// apply the effects it returns, schedule the next request from `nextPoll`.
//
// Unlike the Swift struct, all of its memory is one plain object (`MachineState`), because on the
// server every cron run rebuilds the machine from a checkpoint stored in the database.

import { anyDoorOpen, anyTrunkOpen, chargingIsActive, hasPosition, shiftIsMoving, type Millis, type OnlineState, type StateKind, type VehicleSnapshot } from "./models.js";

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

/** Side effects for the logger to apply to storage. */
export type LoggerEffect =
  | { kind: "stateChanged"; state: StateKind; at: Millis }
  | { kind: "startDrive"; snapshot: VehicleSnapshot }
  | { kind: "recordDrivePosition"; snapshot: VehicleSnapshot }
  | { kind: "finishDrive"; at: Millis }
  | { kind: "startCharge"; snapshot: VehicleSnapshot }
  | { kind: "recordChargeSample"; snapshot: VehicleSnapshot }
  | { kind: "finishCharge"; at: Millis }
  | { kind: "startUpdate"; version: string; at: Millis }
  | { kind: "finishUpdate"; at: Millis }
  | { kind: "recordParkedPosition"; snapshot: VehicleSnapshot }
  | { kind: "reconcileGap"; from: VehicleSnapshot; to: VehicleSnapshot };

export type SleepBlocker = "userPresent" | "preconditioning" | "dogMode" | "sentryMode" | "downloadingUpdate" | "doorsOpen" | "trunkOpen" | "unlocked" | "powerUsage";
export const SLEEP_BLOCKER_LABEL: Record<SleepBlocker, string> = {
  userPresent: "Someone is in the car", preconditioning: "Preconditioning", dogMode: "Dog mode", sentryMode: "Sentry mode",
  downloadingUpdate: "Downloading update", doorsOpen: "A door is open", trunkOpen: "A trunk is open", unlocked: "Car is unlocked",
  powerUsage: "Drawing power",
};

/** Everything the machine remembers between events: serializable, restored on every cron run. */
export interface MachineState {
  state: LoggerState;
  nextPoll: PollPlan;
  lastSnapshot: VehicleSnapshot | null;
  lastUsed: Millis | null;
  sleepBlocker: SleepBlocker | null;
  lastParkedPosition: Millis | null;
  updateVersion: string | null;
}

export const initialMachineState = (): MachineState => ({
  state: { tag: "start" }, nextPoll: { request: "statusOnly", after: 0 }, lastSnapshot: null, lastUsed: null,
  sleepBlocker: null, lastParkedPosition: null, updateVersion: null,
});

export function sleepBlockerFor(s: VehicleSnapshot, settings: LoggerSettings): SleepBlocker | null {
  if (s.isUserPresent === true) return "userPresent";
  if (s.isPreconditioning === true) return "preconditioning";
  if (s.climateKeeperMode === "dog") return "dogMode";
  if (s.sentryMode === true) return "sentryMode";
  if (s.softwareUpdateStatus === "downloading" && (s.softwareUpdateDownloadPercent ?? 0) < 100) return "downloadingUpdate";
  if (anyDoorOpen(s.doorsOpen)) return "doorsOpen";
  if (anyTrunkOpen(s.doorsOpen)) return "trunkOpen";
  if (settings.requireLockedToSleep && s.locked === false) return "unlocked";
  if (s.powerKw != null && s.powerKw > 0) return "powerUsage";
  return null;
}

export class VehicleStateMachine {
  m: MachineState;
  settings: LoggerSettings;

  constructor(settings: LoggerSettings = DEFAULT_SETTINGS, restoring?: MachineState | null) {
    this.settings = settings;
    this.m = restoring ? structuredClone(restoring) : initialMachineState();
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
        fx.push(...this.closeOpenActivities(now), ...this.transition({ tag: "asleep" }, now));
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

    if (prev && this.m.state.tag !== "driving" && now - prev.timestamp >= settings.gapReconcileMinutes * 60_000) {
      fx.push({ kind: "reconcileGap", from: prev, to: s });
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
    if (shiftIsMoving(s.shiftState)) {
      if (this.m.state.tag !== "driving") {
        fx.push(...this.closeOpenActivities(now), { kind: "startDrive", snapshot: s }, ...this.transition({ tag: "driving" }, now));
      }
      fx.push({ kind: "recordDrivePosition", snapshot: s });
      this.m.lastUsed = now;
      this.m.nextPoll = { request: "vehicleData", after: settings.drivingInterval };
      return fx;
    }
    if (this.m.state.tag === "driving") {
      fx.push({ kind: "recordDrivePosition", snapshot: s }, { kind: "finishDrive", at: now }, ...this.transition({ tag: "online" }, now));
      this.m.lastUsed = now;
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
    return k == null || k === oldKind ? [] : [{ kind: "stateChanged", state: k, at }];
  }
}
