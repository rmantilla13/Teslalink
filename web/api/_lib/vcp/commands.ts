// Ported from teslamotors/vehicle-command pkg/vehicle/security.go, actions.go, climate.go, charge.go,
// plus Go's unmarshalVCSECResponse and Infotainment response handling @ f7be19ab (Apache-2.0);
// modified: translated to TypeScript for TeslaLink.
//
// The car controls TeslaLink offers, what each one means for the UI (label, confirmation, OAuth
// scope, whether sending it twice could undo it), the protobuf payload each one sends (the
// plaintext that gets signed and placed in RoutableMessage field 10), and how to read the car's
// decrypted answer. See docs/research/vehicle-commands-spec.md §8 for the table this mirrors and
// §5 step 6 for the answers. Remote start is deliberately absent and must stay that way, and the
// frunk has no close command because there is no remote way to close it.

import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import * as cs from "./gen/car_server_pb.js";
import * as common from "./gen/common_pb.js";
import * as errs from "./gen/errors_pb.js";
import * as vcsec from "./gen/vcsec_pb.js";

/** The car's two command domains (UniversalMessage.Domain): VCSEC handles locks and closures,
 *  Infotainment everything else. */
const VCSEC = 2 as const;
const INFOTAINMENT = 3 as const;

export type CommandName =
  | "lock" | "unlock" | "trunk_open" | "trunk_close" | "frunk_open"
  | "climate_on" | "climate_off" | "set_temps"
  | "charge_start" | "charge_stop" | "set_charge_limit" | "charge_port_open" | "charge_port_close"
  | "sentry_on" | "sentry_off" | "flash_lights" | "honk" | "vent_windows" | "close_windows"
  | "ping";

export interface CommandInfo {
  name: CommandName;
  /** Plain English for the UI, e.g. "Unlock". */
  label: string;
  /** Which domain signs and runs it: 2 = VCSEC, 3 = Infotainment. */
  domain: 2 | 3;
  /** A one-sentence question shown before sending, for commands that open the car up or move
   *  something; null when the command can just be sent. */
  confirm: string | null;
  /** The OAuth scope Fleet API checks for it. */
  scope: "vehicle_cmds" | "vehicle_charging_cmds";
  /** True when sending it twice could undo it (trunk and frunk MOVE may toggle; honk and flash
   *  repeat). Never auto-retry these after an outcome that may have run on the car. */
  toggles: boolean;
}

/** Every command, keyed by name. Domains match the spec's §8 table. */
export const COMMANDS: Record<CommandName, CommandInfo> = {
  lock: { name: "lock", label: "Lock", domain: VCSEC, confirm: null, scope: "vehicle_cmds", toggles: false },
  unlock: { name: "unlock", label: "Unlock", domain: VCSEC, confirm: "Unlock the car so anyone nearby can open it?", scope: "vehicle_cmds", toggles: false },
  trunk_open: { name: "trunk_open", label: "Open trunk", domain: VCSEC, confirm: "Open the rear trunk (if it's already open, this may close it instead)?", scope: "vehicle_cmds", toggles: true },
  trunk_close: { name: "trunk_close", label: "Close trunk", domain: VCSEC, confirm: "Close the rear trunk, with nothing and no one in its way?", scope: "vehicle_cmds", toggles: false },
  frunk_open: { name: "frunk_open", label: "Open frunk", domain: VCSEC, confirm: "Open the frunk, which can't be closed again from here?", scope: "vehicle_cmds", toggles: true },
  climate_on: { name: "climate_on", label: "Turn on climate", domain: INFOTAINMENT, confirm: null, scope: "vehicle_cmds", toggles: false },
  climate_off: { name: "climate_off", label: "Turn off climate", domain: INFOTAINMENT, confirm: null, scope: "vehicle_cmds", toggles: false },
  set_temps: { name: "set_temps", label: "Set temperature", domain: INFOTAINMENT, confirm: null, scope: "vehicle_cmds", toggles: false },
  charge_start: { name: "charge_start", label: "Start charging", domain: INFOTAINMENT, confirm: null, scope: "vehicle_charging_cmds", toggles: false },
  charge_stop: { name: "charge_stop", label: "Stop charging", domain: INFOTAINMENT, confirm: null, scope: "vehicle_charging_cmds", toggles: false },
  set_charge_limit: { name: "set_charge_limit", label: "Set charge limit", domain: INFOTAINMENT, confirm: null, scope: "vehicle_charging_cmds", toggles: false },
  charge_port_open: { name: "charge_port_open", label: "Open charge port", domain: INFOTAINMENT, confirm: null, scope: "vehicle_charging_cmds", toggles: false },
  charge_port_close: { name: "charge_port_close", label: "Close charge port", domain: INFOTAINMENT, confirm: null, scope: "vehicle_charging_cmds", toggles: false },
  sentry_on: { name: "sentry_on", label: "Turn on Sentry Mode", domain: INFOTAINMENT, confirm: null, scope: "vehicle_cmds", toggles: false },
  sentry_off: { name: "sentry_off", label: "Turn off Sentry Mode", domain: INFOTAINMENT, confirm: "Turn off Sentry Mode, so the car stops watching and recording around it?", scope: "vehicle_cmds", toggles: false },
  flash_lights: { name: "flash_lights", label: "Flash lights", domain: INFOTAINMENT, confirm: null, scope: "vehicle_cmds", toggles: true },
  honk: { name: "honk", label: "Honk", domain: INFOTAINMENT, confirm: null, scope: "vehicle_cmds", toggles: true },
  vent_windows: { name: "vent_windows", label: "Vent windows", domain: INFOTAINMENT, confirm: "Vent the windows, leaving them slightly open?", scope: "vehicle_cmds", toggles: false },
  close_windows: { name: "close_windows", label: "Close windows", domain: INFOTAINMENT, confirm: null, scope: "vehicle_cmds", toggles: false },
  // Tesla's docs don't say which scope a ping needs; it changes nothing on the car.
  ping: { name: "ping", label: "Check pairing", domain: INFOTAINMENT, confirm: null, scope: "vehicle_cmds", toggles: false },
};

export type CommandParams = { celsius?: number; percent?: number };

/** Thrown when a command's parameters are missing or out of range; the message can be shown as is. */
export class CommandParamError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CommandParamError";
  }
}

/** Cabin temperature range TeslaLink accepts (°C, inclusive); Tesla doesn't publish one. */
const MIN_CELSIUS = 15;
const MAX_CELSIUS = 28;
/** Charge limit range TeslaLink accepts (%, inclusive); the SDK itself has no range check. */
const MIN_PERCENT = 50;
const MAX_PERCENT = 100;

/** True for one of the names in COMMANDS (and nothing inherited, like "toString"). */
export function isCommandName(x: unknown): x is CommandName {
  return typeof x === "string" && Object.hasOwn(COMMANDS, x);
}

/** Builds the field-10 plaintext for a command, with the domain it goes to. Throws
 *  CommandParamError when set_temps or set_charge_limit get a missing or out-of-range value. */
export function buildCommand(name: CommandName, params: CommandParams = {}): { domain: 2 | 3; payload: Uint8Array } {
  const payload = encode(name, params);
  return { domain: COMMANDS[name].domain, payload };
}

function encode(name: CommandName, params: CommandParams): Uint8Array {
  const none = () => create(common.VoidSchema);
  switch (name) {
    // VCSEC: remote keyless entry and closures (security.go, actions.go).
    case "lock": return rke(vcsec.RKEAction_E.RKE_ACTION_LOCK);
    // UNLOCK is the enum's zero value; protobuf-es still writes it because it's a oneof member (10 00).
    case "unlock": return rke(vcsec.RKEAction_E.RKE_ACTION_UNLOCK);
    // Tesla's OpenTrunk and OpenFrunk send MOVE, not OPEN; what MOVE does to an open trunk isn't stated.
    case "trunk_open": return closure({ rearTrunk: vcsec.ClosureMoveType_E.CLOSURE_MOVE_TYPE_MOVE });
    case "trunk_close": return closure({ rearTrunk: vcsec.ClosureMoveType_E.CLOSURE_MOVE_TYPE_CLOSE });
    case "frunk_open": return closure({ frontTrunk: vcsec.ClosureMoveType_E.CLOSURE_MOVE_TYPE_MOVE });

    // Infotainment: CarServer.Action{ vehicleAction } (climate.go, charge.go, actions.go, security.go).
    case "climate_on": return vehicleAction({ case: "hvacAutoAction", value: create(cs.HvacAutoActionSchema, { powerOn: true }) });
    case "climate_off": return vehicleAction({ case: "hvacAutoAction", value: create(cs.HvacAutoActionSchema, { powerOn: false }) });
    case "set_temps": {
      const celsius = params.celsius;
      if (typeof celsius !== "number" || !Number.isFinite(celsius) || celsius < MIN_CELSIUS || celsius > MAX_CELSIUS) {
        throw new CommandParamError(`Choose a temperature between ${MIN_CELSIUS} and ${MAX_CELSIUS} °C.`);
      }
      // ChangeClimateTemp sends the same value for both sides, with level TEMP_MAX.
      return vehicleAction({
        case: "hvacTemperatureAdjustmentAction",
        value: create(cs.HvacTemperatureAdjustmentActionSchema, {
          level: create(cs.HvacTemperatureAdjustmentAction_TemperatureSchema, { type: { case: "TEMPMAX", value: none() } }),
          driverTempCelsius: celsius,
          passengerTempCelsius: celsius,
        }),
      });
    }
    case "charge_start": return vehicleAction({ case: "chargingStartStopAction", value: create(cs.ChargingStartStopActionSchema, { chargingAction: { case: "start", value: none() } }) });
    case "charge_stop": return vehicleAction({ case: "chargingStartStopAction", value: create(cs.ChargingStartStopActionSchema, { chargingAction: { case: "stop", value: none() } }) });
    case "set_charge_limit": {
      const percent = params.percent;
      if (typeof percent !== "number" || !Number.isInteger(percent) || percent < MIN_PERCENT || percent > MAX_PERCENT) {
        throw new CommandParamError(`Choose a whole-number charge limit between ${MIN_PERCENT} and ${MAX_PERCENT} %.`);
      }
      return vehicleAction({ case: "chargingSetLimitAction", value: create(cs.ChargingSetLimitActionSchema, { percent }) });
    }
    // The SDK opens and closes the port through Infotainment, not VCSEC's ClosureMoveRequest.chargePort.
    case "charge_port_open": return vehicleAction({ case: "chargePortDoorOpen", value: create(cs.ChargePortDoorOpenSchema) });
    case "charge_port_close": return vehicleAction({ case: "chargePortDoorClose", value: create(cs.ChargePortDoorCloseSchema) });
    case "sentry_on": return vehicleAction({ case: "vehicleControlSetSentryModeAction", value: create(cs.VehicleControlSetSentryModeActionSchema, { on: true }) });
    case "sentry_off": return vehicleAction({ case: "vehicleControlSetSentryModeAction", value: create(cs.VehicleControlSetSentryModeActionSchema, { on: false }) });
    case "flash_lights": return vehicleAction({ case: "vehicleControlFlashLightsAction", value: create(cs.VehicleControlFlashLightsActionSchema) });
    case "honk": return vehicleAction({ case: "vehicleControlHonkHornAction", value: create(cs.VehicleControlHonkHornActionSchema) });
    case "vent_windows": return vehicleAction({ case: "vehicleControlWindowAction", value: create(cs.VehicleControlWindowActionSchema, { action: { case: "vent", value: none() } }) });
    case "close_windows": return vehicleAction({ case: "vehicleControlWindowAction", value: create(cs.VehicleControlWindowActionSchema, { action: { case: "close", value: none() } }) });
    // The pairing check: a ping only succeeds once the car accepts TeslaLink's key.
    case "ping": return vehicleAction({ case: "ping", value: create(cs.PingSchema, { pingId: 1 }) });
    default: {
      // A name cast from a request body that isn't a CommandName ends up here.
      const unknown: never = name;
      throw new CommandParamError(`There's no command called ${JSON.stringify(unknown)}.`);
    }
  }
}

/** VCSEC.UnsignedMessage{ RKEAction }. */
function rke(action: vcsec.RKEAction_E.RKE_ACTION_LOCK | vcsec.RKEAction_E.RKE_ACTION_UNLOCK): Uint8Array {
  return toBinary(vcsec.UnsignedMessageSchema, create(vcsec.UnsignedMessageSchema, { subMessage: { case: "RKEAction", value: action } }));
}

/** VCSEC.UnsignedMessage{ closureMoveRequest }. */
function closure(move: { rearTrunk?: vcsec.ClosureMoveType_E; frontTrunk?: vcsec.ClosureMoveType_E }): Uint8Array {
  const request = create(vcsec.ClosureMoveRequestSchema, move);
  return toBinary(vcsec.UnsignedMessageSchema, create(vcsec.UnsignedMessageSchema, { subMessage: { case: "closureMoveRequest", value: request } }));
}

/** CarServer.Action{ vehicleAction = VehicleAction{ <msg> } }. */
function vehicleAction(msg: cs.VehicleAction["vehicleActionMsg"]): Uint8Array {
  const action = create(cs.ActionSchema, { actionMsg: { case: "vehicleAction", value: create(cs.VehicleActionSchema, { vehicleActionMsg: msg }) } });
  return toBinary(cs.ActionSchema, action);
}

// ---- Answers ----

/** What the car's domain said about a command, from the decrypted field-10 plaintext:
 *  ok = it ran; failed = the car refused it, and it didn't run; busy = try again shortly (it didn't
 *  run); unverified = it may or may not have run, so don't retry a command that toggles. */
export type DomainOutcome =
  | { kind: "ok" }
  | { kind: "failed"; reason: string }
  | { kind: "busy" }
  | { kind: "unverified"; reason: string };

const UNREADABLE = "the car's answer couldn't be read";

/** VCSEC's Errors.GenericError_E, as the end of "The car refused: …". */
const GENERIC_ERROR_REASON: Record<errs.GenericError_E, string> = {
  [errs.GenericError_E.GENERICERROR_NONE]: "it didn't say why",
  [errs.GenericError_E.GENERICERROR_UNKNOWN]: "it didn't say why",
  [errs.GenericError_E.GENERICERROR_CLOSURES_OPEN]: "a door or trunk is open",
  [errs.GenericError_E.GENERICERROR_ALREADY_ON]: "it's already on",
  [errs.GenericError_E.GENERICERROR_DISABLED_FOR_USER_COMMAND]: "it's turned off for remote commands on this car",
  [errs.GenericError_E.GENERICERROR_VEHICLE_NOT_IN_PARK]: "the car isn't in Park",
  [errs.GenericError_E.GENERICERROR_UNAUTHORIZED]: "TeslaLink's key isn't allowed to do that",
  [errs.GenericError_E.GENERICERROR_NOT_ALLOWED_OVER_TRANSPORT]: "the car doesn't allow it over the internet",
};

/** Reads a VCSEC (domain 2) answer: VCSEC.FromVCSECMessage, as Go's unmarshalVCSECResponse does. */
export function parseVcsecResponse(plaintext: Uint8Array): DomainOutcome {
  // "An empty message indicates success."
  if (plaintext.length === 0) return { kind: "ok" };
  let message: vcsec.FromVCSECMessage;
  try {
    message = fromBinary(vcsec.FromVCSECMessageSchema, plaintext);
  } catch {
    return { kind: "unverified", reason: UNREADABLE }; // Go: CommandError{PossibleSuccess: true}
  }
  const sub = message.subMessage;
  if (sub.case === "nominalError") {
    // proto3 enums are open, so a newer firmware can send a code this table doesn't know.
    const code = sub.value.genericError;
    const reason = Object.hasOwn(GENERIC_ERROR_REASON, code) ? GENERIC_ERROR_REASON[code] : `it gave error code ${code}`;
    return { kind: "failed", reason };
  }
  if (sub.case === "commandStatus") {
    const status = sub.value;
    const operation = status.operationStatus;
    if (operation === vcsec.OperationStatus_E.OPERATIONSTATUS_WAIT) return { kind: "busy" };
    if (operation === vcsec.OperationStatus_E.OPERATIONSTATUS_ERROR) {
      const details = status.subMessage;
      if (details.case === "signedMessageStatus") return { kind: "unverified", reason: `the car reported a signing error (code ${details.value.signedMessageInformation})` };
      // Without a signing status, ERROR is final and the command didn't run (Go: a key-list code
      // is a KeychainError, anything else ErrUnknown). Reasons follow "The car refused: ".
      const code = details.case === "whitelistOperationStatus" ? details.value.whitelistOperationInformation : vcsec.WhitelistOperation_information_E.WHITELISTOPERATION_INFORMATION_NONE;
      if (code !== vcsec.WhitelistOperation_information_E.WHITELISTOPERATION_INFORMATION_NONE) return { kind: "failed", reason: `its key list reported an error (${keyListWords(code)})` };
      return { kind: "failed", reason: "it reported an error but didn't say why" };
    }
    // A reply that still carries a commandStatus (OK, or ERROR with a signing status above) isn't
    // VCSEC's final answer: Go would wait for another one and finally report "may have succeeded".
    // Over Fleet API there is only this one, so TeslaLink reports it as unverified, keeping what
    // the car said in the reason.
    if (operation === vcsec.OperationStatus_E.OPERATIONSTATUS_OK) return { kind: "unverified", reason: "the car accepted it but didn't confirm it finished" };
    return { kind: "unverified", reason: `the car sent an unknown status (${operation})` };
  }
  // Anything else (no sub-message, a vehicle status, unknown fields) is final and not an error.
  return { kind: "ok" };
}

/** A VCSEC key-list code in words, from its enum name ("…_WHITELIST_FULL" → "whitelist full"); a
 *  code newer than this table gives its number. */
function keyListWords(code: vcsec.WhitelistOperation_information_E): string {
  const name: string | undefined = vcsec.WhitelistOperation_information_E[code];
  return name ? name.replace(/^WHITELISTOPERATION_INFORMATION_/, "").toLowerCase().replaceAll("_", " ") : `code ${code}`;
}

/** Reads an Infotainment (domain 3) answer: CarServer.Response. Only actionStatus.result ERROR
 *  (which is 1 in CarServer's enum, not 2) is a failure; anything else, even an empty answer, ran. */
export function parseInfotainmentResponse(plaintext: Uint8Array): DomainOutcome {
  let response: cs.Response;
  try {
    response = fromBinary(cs.ResponseSchema, plaintext);
  } catch {
    return { kind: "unverified", reason: UNREADABLE };
  }
  const status = response.actionStatus;
  if (status?.result === cs.OperationStatus_E.OPERATIONSTATUS_ERROR) {
    const reason = status.resultReason?.reason;
    const text = reason?.case === "plainText" ? reason.value : "";
    // Shown verbatim (e.g. "already_set"): the car's own words are the most useful thing here.
    return { kind: "failed", reason: text || "unspecified error" };
  }
  return { kind: "ok" };
}
