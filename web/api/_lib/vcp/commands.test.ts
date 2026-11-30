// Tests for the command table, payload builder and answer parsers against
// docs/research/vehicle-commands-spec.md: §8 (every payload, byte for byte), §1.4 (oneof zero
// values are written) and §5 step 6 (VCSEC and Infotainment answers).

import { readFileSync } from "node:fs";
import { create, fromBinary, toBinary, type MessageInitShape } from "@bufbuild/protobuf";
import { describe, expect, it } from "vitest";
import {
  buildCommand, COMMANDS, CommandParamError, isCommandName, parseInfotainmentResponse, parseVcsecResponse,
  type CommandName, type CommandParams,
} from "./commands.js";
import * as cs from "./gen/car_server_pb.js";
import * as errs from "./gen/errors_pb.js";
import * as um from "./gen/universal_message_pb.js";
import * as vcsec from "./gen/vcsec_pb.js";

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const bytes = (h: string) => new Uint8Array(Buffer.from(h, "hex"));
const NAMES = Object.keys(COMMANDS) as CommandName[];

/** §8 "Payload P (hex)", one row per command (Close frunk, Wake and Remote start have none). */
const SPEC_ROWS: [CommandName, CommandParams | undefined, 2 | 3, string][] = [
  ["lock", undefined, 2, "1001"],
  ["unlock", undefined, 2, "1000"],
  ["trunk_open", undefined, 2, "22022801"],
  ["trunk_close", undefined, 2, "22022804"],
  ["frunk_open", undefined, 2, "22023001"],
  ["climate_on", undefined, 3, "120452020801"],
  ["climate_off", undefined, 3, "12025200"],
  ["set_temps", { celsius: 21.0 }, 3, "1210720e2a021a00350000a8413d0000a841"],
  ["charge_start", undefined, 3, "120432021200"],
  ["charge_stop", undefined, 3, "120432022a00"],
  ["set_charge_limit", { percent: 80 }, 3, "12042a020850"],
  ["charge_port_open", undefined, 3, "1203f20300"],
  ["charge_port_close", undefined, 3, "1203ea0300"],
  ["sentry_on", undefined, 3, "1205f201020801"],
  ["sentry_off", undefined, 3, "1203f20100"],
  ["flash_lights", undefined, 3, "1203d20100"],
  ["honk", undefined, 3, "1203da0100"],
  ["vent_windows", undefined, 3, "12059202021a00"],
  ["close_windows", undefined, 3, "12059202022200"],
  // §8 note: the pairing check, VehicleAction.ping{ ping_id: 1 }.
  ["ping", undefined, 3, "1205f202020801"],
];

/** A valid parameter set for every command, so loops can build each one. */
const paramsFor = (name: CommandName): CommandParams | undefined =>
  name === "set_temps" ? { celsius: 21 } : name === "set_charge_limit" ? { percent: 80 } : undefined;

describe("command payloads (spec §8)", () => {
  it.each(SPEC_ROWS)("%s builds the spec's bytes", (name, params, domain, want) => {
    const built = buildCommand(name, params);
    expect(hex(built.payload)).toBe(want);
    expect(built.domain).toBe(domain);
  });

  it("covers every command in the table, and nothing else", () => {
    expect(SPEC_ROWS.map(([n]) => n).sort()).toEqual([...NAMES].sort());
  });

  it("writes zero-valued oneof members and omits zero scalars outside a oneof (§1.4)", () => {
    expect(hex(buildCommand("unlock").payload)).toBe("1000"); // RKE_ACTION_UNLOCK = 0, still written
    expect(hex(buildCommand("climate_off").payload)).toBe("12025200"); // power_on = false omitted
    expect(hex(buildCommand("sentry_off").payload)).toBe("1203f20100"); // on = false omitted
  });

  it("takes the domain from COMMANDS, which uses UniversalMessage's numbers", () => {
    expect(um.Domain.VEHICLE_SECURITY).toBe(2);
    expect(um.Domain.INFOTAINMENT).toBe(3);
    for (const name of NAMES) expect(buildCommand(name, paramsFor(name)).domain).toBe(COMMANDS[name].domain);
  });

  it("builds payloads that decode as the right message for their domain", () => {
    for (const name of NAMES) {
      const { domain, payload } = buildCommand(name, paramsFor(name));
      if (domain === 2) {
        const msg = fromBinary(vcsec.UnsignedMessageSchema, payload);
        expect(["RKEAction", "closureMoveRequest"]).toContain(msg.subMessage.case);
      } else {
        const msg = fromBinary(cs.ActionSchema, payload);
        expect(msg.actionMsg.case).toBe("vehicleAction");
        expect(msg.actionMsg.value?.vehicleActionMsg.case).toBeDefined();
      }
    }
  });

  it("sends the chosen temperature for both sides with level TEMP_MAX", () => {
    for (const celsius of [15, 22.5, 28]) {
      const msg = fromBinary(cs.ActionSchema, buildCommand("set_temps", { celsius }).payload);
      const va = msg.actionMsg.value?.vehicleActionMsg;
      expect(va?.case).toBe("hvacTemperatureAdjustmentAction");
      if (va?.case !== "hvacTemperatureAdjustmentAction") return;
      expect(va.value.driverTempCelsius).toBe(celsius);
      expect(va.value.passengerTempCelsius).toBe(celsius);
      expect(va.value.level?.type.case).toBe("TEMPMAX");
    }
  });
});

describe("remote start and frunk close don't exist", () => {
  it("never names remote start's RKE action in the source", () => {
    const source = readFileSync(new URL("./commands.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/REMOTE_DRIVE/);
  });

  it("only ever sends lock or unlock as an RKE action", () => {
    for (const name of NAMES) {
      const { domain, payload } = buildCommand(name, paramsFor(name));
      if (domain !== 2) continue;
      const msg = fromBinary(vcsec.UnsignedMessageSchema, payload);
      if (msg.subMessage.case === "RKEAction") {
        expect([vcsec.RKEAction_E.RKE_ACTION_LOCK, vcsec.RKEAction_E.RKE_ACTION_UNLOCK]).toContain(msg.subMessage.value);
      }
    }
  });

  it("has no command for them, and refuses their names", () => {
    for (const name of ["remote_start", "remote_drive", "frunk_close"]) {
      expect(isCommandName(name)).toBe(false);
      expect(() => buildCommand(name as CommandName)).toThrow(CommandParamError);
    }
  });
});

describe("parameter checks", () => {
  it("accepts temperatures from 15 to 28 °C inclusive", () => {
    for (const celsius of [15, 21.5, 28]) expect(() => buildCommand("set_temps", { celsius })).not.toThrow();
  });

  it("refuses a missing, non-numeric, non-finite or out-of-range temperature", () => {
    const bad: unknown[] = [undefined, "21", null, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 14.9, 28.1, 0, -5, 100];
    for (const celsius of bad) {
      const e = (() => { try { buildCommand("set_temps", { celsius } as CommandParams); } catch (x) { return x; } })();
      expect(e, `celsius ${String(celsius)}`).toBeInstanceOf(CommandParamError);
      expect((e as Error).message).toBe("Choose a temperature between 15 and 28 °C.");
    }
    expect(() => buildCommand("set_temps")).toThrow(CommandParamError);
  });

  it("accepts whole-number charge limits from 50 to 100 % inclusive", () => {
    expect(hex(buildCommand("set_charge_limit", { percent: 50 }).payload)).toBe("12042a020832");
    expect(hex(buildCommand("set_charge_limit", { percent: 100 }).payload)).toBe("12042a020864");
  });

  it("refuses a missing, non-numeric, fractional or out-of-range charge limit", () => {
    const bad: unknown[] = [undefined, "80", null, Number.NaN, Number.POSITIVE_INFINITY, 49, 101, 80.5, 0, -80];
    for (const percent of bad) {
      const e = (() => { try { buildCommand("set_charge_limit", { percent } as CommandParams); } catch (x) { return x; } })();
      expect(e, `percent ${String(percent)}`).toBeInstanceOf(CommandParamError);
      expect((e as Error).message).toBe("Choose a whole-number charge limit between 50 and 100 %.");
    }
  });

  it("ignores parameters a command doesn't take", () => {
    expect(hex(buildCommand("lock", { celsius: 99, percent: 1 }).payload)).toBe("1001");
  });
});

describe("COMMANDS metadata", () => {
  it("keys each entry by its own name, with a label", () => {
    for (const name of NAMES) {
      expect(COMMANDS[name].name).toBe(name);
      expect(COMMANDS[name].label.length).toBeGreaterThan(0);
    }
  });

  it("asks for confirmation on exactly unlock, trunk open/close, frunk open, sentry off and vent", () => {
    const confirmed = NAMES.filter((n) => COMMANDS[n].confirm !== null).sort();
    expect(confirmed).toEqual(["frunk_open", "sentry_off", "trunk_close", "trunk_open", "unlock", "vent_windows"]);
    for (const n of confirmed) {
      // One sentence, ending in a question mark and with no other sentence ending before it.
      expect(COMMANDS[n].confirm).toMatch(/^[A-Z][^.!?]*\?$/);
    }
  });

  it("uses the charging scope for charging, the limit and the charge port", () => {
    const charging = NAMES.filter((n) => COMMANDS[n].scope === "vehicle_charging_cmds").sort();
    expect(charging).toEqual(["charge_port_close", "charge_port_open", "charge_start", "charge_stop", "set_charge_limit"]);
    for (const n of NAMES) if (!charging.includes(n)) expect(COMMANDS[n].scope).toBe("vehicle_cmds");
  });

  it("marks exactly trunk open, frunk open, honk and flash as toggles", () => {
    expect(NAMES.filter((n) => COMMANDS[n].toggles).sort()).toEqual(["flash_lights", "frunk_open", "honk", "trunk_open"]);
  });

  it("puts locks and closures on VCSEC and the rest on Infotainment", () => {
    const vcsecNames = NAMES.filter((n) => COMMANDS[n].domain === 2).sort();
    expect(vcsecNames).toEqual(["frunk_open", "lock", "trunk_close", "trunk_open", "unlock"]);
    for (const [name, , domain] of SPEC_ROWS) expect(COMMANDS[name].domain).toBe(domain);
  });
});

describe("isCommandName", () => {
  it("accepts every command", () => {
    for (const name of NAMES) expect(isCommandName(name)).toBe(true);
  });

  it("refuses inherited names and non-strings", () => {
    for (const x of ["__proto__", "toString", "constructor", "hasOwnProperty", "", "LOCK", 1, null, undefined, {}, ["lock"]]) {
      expect(isCommandName(x)).toBe(false);
    }
  });
});

describe("VCSEC answers (spec §5 step 6)", () => {
  const encode = (sub: vcsec.FromVCSECMessage["subMessage"]) =>
    toBinary(vcsec.FromVCSECMessageSchema, create(vcsec.FromVCSECMessageSchema, { subMessage: sub }));
  const nominal = (genericError: errs.GenericError_E) =>
    encode({ case: "nominalError", value: create(errs.NominalErrorSchema, { genericError }) });
  const commandStatus = (init: MessageInitShape<typeof vcsec.CommandStatusSchema>) =>
    encode({ case: "commandStatus", value: create(vcsec.CommandStatusSchema, init) });

  it("treats an empty answer as success", () => {
    expect(parseVcsecResponse(new Uint8Array())).toEqual({ kind: "ok" });
  });

  it("turns a nominal error into a readable failure", () => {
    expect(parseVcsecResponse(nominal(errs.GenericError_E.GENERICERROR_CLOSURES_OPEN))).toEqual({ kind: "failed", reason: "a door or trunk is open" });
    expect(parseVcsecResponse(nominal(errs.GenericError_E.GENERICERROR_VEHICLE_NOT_IN_PARK))).toEqual({ kind: "failed", reason: "the car isn't in Park" });
    expect(parseVcsecResponse(nominal(errs.GenericError_E.GENERICERROR_ALREADY_ON))).toEqual({ kind: "failed", reason: "it's already on" });
    expect(parseVcsecResponse(nominal(errs.GenericError_E.GENERICERROR_UNAUTHORIZED)).kind).toBe("failed");
  });

  it("still fails a nominal error with code NONE (an empty NominalError is written: 'f202 00')", () => {
    const answer = nominal(errs.GenericError_E.GENERICERROR_NONE);
    expect(hex(answer)).toBe("f20200");
    expect(parseVcsecResponse(answer)).toEqual({ kind: "failed", reason: "it didn't say why" });
  });

  it("names an error code it doesn't know", () => {
    expect(parseVcsecResponse(nominal(42 as errs.GenericError_E))).toEqual({ kind: "failed", reason: "it gave error code 42" });
  });

  it("reports a WAIT command status as busy", () => {
    expect(parseVcsecResponse(commandStatus({ operationStatus: vcsec.OperationStatus_E.OPERATIONSTATUS_WAIT }))).toEqual({ kind: "busy" });
  });

  it("reports OK, ERROR with a signing status, and an unknown status as unverified, keeping what the car said", () => {
    const ok = parseVcsecResponse(commandStatus({ operationStatus: vcsec.OperationStatus_E.OPERATIONSTATUS_OK }));
    expect(ok).toEqual({ kind: "unverified", reason: "the car accepted it but didn't confirm it finished" });

    const signing = parseVcsecResponse(commandStatus({
      operationStatus: vcsec.OperationStatus_E.OPERATIONSTATUS_ERROR,
      subMessage: { case: "signedMessageStatus", value: create(vcsec.SignedMessage_statusSchema, { counter: 7, signedMessageInformation: vcsec.SignedMessage_information_E.SIGNEDMESSAGE_INFORMATION_FAULT_INVALID_TOKEN }) },
    }));
    expect(signing).toEqual({ kind: "unverified", reason: "the car reported a signing error (code 4)" });

    const unknown = parseVcsecResponse(commandStatus({ operationStatus: 7 as vcsec.OperationStatus_E }));
    expect(unknown).toEqual({ kind: "unverified", reason: "the car sent an unknown status (7)" });
  });

  it("fails an ERROR with a key-list code or without details, as Go does (KeychainError, ErrUnknown)", () => {
    const keyList = (code: vcsec.WhitelistOperation_information_E) => parseVcsecResponse(commandStatus({
      operationStatus: vcsec.OperationStatus_E.OPERATIONSTATUS_ERROR,
      subMessage: { case: "whitelistOperationStatus", value: create(vcsec.WhitelistOperation_statusSchema, { whitelistOperationInformation: code }) },
    }));
    expect(keyList(vcsec.WhitelistOperation_information_E.WHITELISTOPERATION_INFORMATION_WHITELIST_FULL)).toEqual({ kind: "failed", reason: "its key list reported an error (whitelist full)" });
    expect(keyList(vcsec.WhitelistOperation_information_E.WHITELISTOPERATION_INFORMATION_PUBLIC_KEY_NOT_ON_WHITELIST)).toEqual({ kind: "failed", reason: "its key list reported an error (public key not on whitelist)" });
    expect(keyList(99 as vcsec.WhitelistOperation_information_E)).toEqual({ kind: "failed", reason: "its key list reported an error (code 99)" });

    // A key-list status with code NONE, or no sub-message at all: an error without a reason.
    const why = { kind: "failed", reason: "it reported an error but didn't say why" };
    expect(keyList(vcsec.WhitelistOperation_information_E.WHITELISTOPERATION_INFORMATION_NONE)).toEqual(why);
    expect(parseVcsecResponse(commandStatus({ operationStatus: vcsec.OperationStatus_E.OPERATIONSTATUS_ERROR }))).toEqual(why);

    // Each reason is a clause that follows "The car refused: ".
    for (const r of [keyList(4 as vcsec.WhitelistOperation_information_E), keyList(0 as vcsec.WhitelistOperation_information_E)]) {
      expect(r.kind === "failed" && r.reason).toMatch(/^[a-z][^.]*[^.]$/);
    }
  });

  it("reports bytes that aren't a protobuf as unverified", () => {
    for (const garbage of ["0f", "0a0501", "ff", "22ffffffff0f"]) {
      expect(parseVcsecResponse(bytes(garbage)), garbage).toEqual({ kind: "unverified", reason: "the car's answer couldn't be read" });
    }
  });

  it("treats a well-formed answer with only unknown fields or a vehicle status as success, as Go does", () => {
    expect(parseVcsecResponse(bytes("980601"))).toEqual({ kind: "ok" }); // field 99 = varint 1, unknown to VCSEC
    const status = encode({ case: "vehicleStatus", value: create(vcsec.VehicleStatusSchema, { vehicleLockState: vcsec.VehicleLockState_E.VEHICLELOCKSTATE_LOCKED }) });
    expect(parseVcsecResponse(status)).toEqual({ kind: "ok" });
  });
});

describe("Infotainment answers (spec §5 step 6)", () => {
  const encode = (init: MessageInitShape<typeof cs.ResponseSchema>) =>
    toBinary(cs.ResponseSchema, create(cs.ResponseSchema, init));

  it("treats an empty answer as success", () => {
    expect(parseInfotainmentResponse(new Uint8Array())).toEqual({ kind: "ok" });
  });

  it("fails on actionStatus ERROR (1 in CarServer's enum), passing the car's reason on verbatim", () => {
    const answer = encode({
      actionStatus: create(cs.ActionStatusSchema, {
        result: cs.OperationStatus_E.OPERATIONSTATUS_ERROR,
        resultReason: create(cs.ResultReasonSchema, { reason: { case: "plainText", value: "already_set" } }),
      }),
    });
    expect(parseInfotainmentResponse(answer)).toEqual({ kind: "failed", reason: "already_set" });
  });

  it("says 'unspecified error' when an ERROR has no reason", () => {
    const noReason = encode({ actionStatus: create(cs.ActionStatusSchema, { result: cs.OperationStatus_E.OPERATIONSTATUS_ERROR }) });
    expect(parseInfotainmentResponse(noReason)).toEqual({ kind: "failed", reason: "unspecified error" });
    const emptyText = encode({
      actionStatus: create(cs.ActionStatusSchema, {
        result: cs.OperationStatus_E.OPERATIONSTATUS_ERROR,
        resultReason: create(cs.ResultReasonSchema, { reason: { case: "plainText", value: "" } }),
      }),
    });
    expect(parseInfotainmentResponse(emptyText)).toEqual({ kind: "failed", reason: "unspecified error" });
  });

  it("treats OK, a missing actionStatus, other result values and a ping reply as success", () => {
    expect(parseInfotainmentResponse(encode({ actionStatus: create(cs.ActionStatusSchema, { result: cs.OperationStatus_E.OPERATIONSTATUS_OK }) }))).toEqual({ kind: "ok" });
    expect(parseInfotainmentResponse(encode({ responseMsg: { case: "ping", value: create(cs.PingSchema, { pingId: 1 }) } }))).toEqual({ kind: "ok" });
    // VCSEC's ERROR is 2; in CarServer's enum 2 means nothing, so it isn't a failure.
    expect(parseInfotainmentResponse(encode({ actionStatus: create(cs.ActionStatusSchema, { result: 2 as cs.OperationStatus_E }) }))).toEqual({ kind: "ok" });
  });

  it("reports bytes that aren't a protobuf as unverified", () => {
    for (const garbage of ["0f", "0a0501", "ff"]) {
      expect(parseInfotainmentResponse(bytes(garbage)), garbage).toEqual({ kind: "unverified", reason: "the car's answer couldn't be read" });
    }
  });
});
