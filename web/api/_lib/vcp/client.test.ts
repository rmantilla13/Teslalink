// Ported from teslamotors/vehicle-command pkg/protocol/protocol.md, internal/authentication/window_test.go
// and the dispatcher's retry rules @ f7be19ab (Apache-2.0); modified: translated to TypeScript for
// TeslaLink.
//
// CommandClient end to end against the simulated car (testing/fakeCar.ts): signing methods, counters
// spent before sending, the strict retry policy, and each way a command can end. Also the spec's
// envelopes reproduced byte for byte by the client (§3.1, §9.2, §9.4: the §9.4 ones are derived from
// Go's construction, not Tesla's repository), the reply reader on the §9.4 response, and the fake
// car's counter window against Tesla's TestSlidingWindow (§9.5).

import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { describe, expect, it } from "vitest";
import * as um from "./gen/universal_message_pb.js";
import { CommandClient, readCommandReply, type CommandResult, type SessionStore } from "./client.js";
import { buildCommand, COMMANDS, type CommandName, type CommandParams } from "./commands.js";
import { appKeyFromScalar } from "./keys.js";
import { decodeReply, type SessionState } from "./session.js";
import { CLIENT_SCALAR, FakeCar, fleetFetchFor, MemorySessionStore, TEST_VIN, updateSlidingWindow, type FakeCarKnobs } from "./testing/fakeCar.js";
import { FleetTransport, type Transport, type TransportResult } from "./transport.js";

const H = (s: string) => Buffer.from(s, "hex");
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const canonical = (b: Uint8Array) => hex(toBinary(um.RoutableMessageSchema, fromBinary(um.RoutableMessageSchema, b)));

const app = appKeyFromScalar(CLIENT_SCALAR);
const T = 1_764_500_000_000;
const cmd = (name: CommandName, params?: CommandParams) => ({ ...buildCommand(name, params), toggles: COMMANDS[name].toggles });

/** A client and a fake car sharing a clock that only moves when the client sleeps. */
function rig(knobs: Partial<FakeCarKnobs> = {}, o: { counter?: number; wrap?: (car: FakeCar, store: MemorySessionStore) => Transport } = {}) {
  const clock = { t: T };
  const now = () => clock.t;
  const sleeps: number[] = [];
  const sleep = async (ms: number) => { sleeps.push(ms); clock.t += ms; };
  const car = new FakeCar({ pairedKey: app.publicKey, now, knobs, counter: o.counter });
  const store = new MemorySessionStore();
  const transport = o.wrap ? o.wrap(car, store) : car;
  const client = new CommandClient({ vin: TEST_VIN, appKey: app, store, transport, now, sleep });
  return { car, store, client, clock, sleeps, deadline: T + 25_000 };
}

describe("client: commands reach the fake car", () => {
  it("locks and unlocks over HMAC (VCSEC), after one handshake", async () => {
    const { car, client, store, deadline } = rig();
    expect(await client.send(cmd("lock"), deadline)).toEqual({ outcome: "ok", detail: "", method: "hmac", attempts: 1 });
    expect(await client.send(cmd("unlock"), deadline)).toEqual({ outcome: "ok", detail: "", method: "hmac", attempts: 1 });
    expect(car.executed.map((e) => [e.domain, hex(e.payload), e.method, e.counter])).toEqual([[2, "1001", "hmac", 7], [2, "1000", "hmac", 8]]);
    expect(car.messages("handshake")).toHaveLength(1);
    expect(store.peek(2)?.counter).toBe(8);
    expect(store.peek(3)).toBeNull(); // sessions are made only when needed
  });

  it("uses detached for Infotainment when the car supports it, with the full command rebuilt on the car", async () => {
    const { car, client, deadline } = rig({ supportsDetached: true });
    for (const name of ["flash_lights", "climate_on"] as const) {
      expect(await client.send(cmd(name), deadline)).toMatchObject({ outcome: "ok", method: "detached", attempts: 1 });
    }
    expect(car.executed.map((e) => [hex(e.payload), e.method])).toEqual([["1203d20100", "detached"], ["120452020801", "detached"]]);
    // The plaintext command never travels: field 10 holds only the encrypted inner bytes.
    expect(car.messages("command").every((m) => m.method === "detached" && m.nonce?.length === 24)).toBe(true);
  });

  it("uses HMAC for Infotainment when the car doesn't support detached, and always for VCSEC", async () => {
    const plain = rig();
    expect(await plain.client.send(cmd("flash_lights"), plain.deadline)).toMatchObject({ outcome: "ok", method: "hmac" });
    expect(await plain.client.send(cmd("climate_on"), plain.deadline)).toMatchObject({ outcome: "ok", method: "hmac" });
    const detached = rig({ supportsDetached: true });
    expect(await detached.client.send(cmd("lock"), detached.deadline)).toMatchObject({ outcome: "ok", method: "hmac" });
    expect(await detached.client.send(cmd("trunk_open"), detached.deadline)).toMatchObject({ outcome: "ok", method: "hmac" });
  });

  it("sets the cabin temperature", async () => {
    const { car, client, deadline } = rig({ supportsDetached: true });
    expect((await client.send(cmd("set_temps", { celsius: 21 }), deadline)).outcome).toBe("ok");
    expect(hex(car.executed[0].payload)).toBe("1210720e2a021a00350000a8413d0000a841");
  });

  it("spends each counter in the store before the message leaves, always going up", async () => {
    const seen: { counter: number; stored?: number }[] = [];
    const { client, deadline } = rig({}, {
      wrap: (car, store) => ({
        send: async (bytes, opts) => {
          const m = fromBinary(um.RoutableMessageSchema, bytes);
          if (m.subSigData.case === "signatureData" && m.subSigData.value.sigType.case === "HMACPersonalizedData") {
            seen.push({ counter: m.subSigData.value.sigType.value.counter, stored: store.peek(3)?.counter });
          }
          return car.send(bytes, opts);
        },
      }),
    });
    for (const name of ["honk", "flash_lights", "climate_off"] as const) expect((await client.send(cmd(name), deadline)).outcome).toBe("ok");
    expect(seen).toEqual([{ counter: 7, stored: 7 }, { counter: 8, stored: 8 }, { counter: 9, stored: 9 }]);
  });

  it("signs each message with a 10 s lifetime when there's time, on the car's clock", async () => {
    const { car, client, deadline } = rig();
    await client.send(cmd("honk"), deadline);
    const [m] = car.messages("command");
    expect(m.expiresAt! - m.clock).toBe(10);
    expect(m.flags).toBe(2);
  });
});

describe("client: retries only when the car turned the message away", () => {
  it("BUSY: waits 1 s and sends a brand-new message", async () => {
    const { car, client, sleeps, deadline } = rig({ busyOnce: true });
    expect(await client.send(cmd("honk"), deadline)).toEqual({ outcome: "ok", detail: "", method: "hmac", attempts: 2 });
    expect(sleeps).toEqual([1_000]);
    expect(car.executed).toHaveLength(1);
    const [first, second] = car.messages("command");
    expect(second.uuid).not.toBe(first.uuid);
    expect(second.routingAddress).not.toBe(first.routingAddress);
    expect(second.counter).toBeGreaterThan(first.counter!);
    expect(second.tag).not.toBe(first.tag);
    expect(second.expiresAt).toBeGreaterThan(first.expiresAt!);
  });

  it("VCSEC commandStatus WAIT: retried", async () => {
    const { car, client, deadline } = rig({ vcsecWaitOnce: true });
    expect(await client.send(cmd("lock"), deadline)).toMatchObject({ outcome: "ok", attempts: 2 });
    expect(car.executed).toHaveLength(1);
  });

  it("INVALID_SIGNATURE with verified session info: resyncs from it (no new handshake) and succeeds", async () => {
    const { car, client, store, deadline } = rig({ invalidSignatureOnce: "tagged" });
    expect(await client.send(cmd("flash_lights"), deadline)).toMatchObject({ outcome: "ok", attempts: 2 });
    expect(car.messages("handshake")).toHaveLength(1);
    const [first, second] = car.messages("command");
    // The car's counter jumped past its window; the second message is beyond it.
    expect(second.counter).toBeGreaterThan(first.counter! + 32);
    expect(store.peek(3)?.counter).toBe(second.counter);
  });

  it("INVALID_SIGNATURE with no session info, or a tag that doesn't verify: hand-shakes again first", async () => {
    for (const mode of ["none", "bad_tag"] as const) {
      const { car, client, deadline } = rig({ invalidSignatureOnce: mode });
      expect(await client.send(cmd("flash_lights"), deadline), mode).toMatchObject({ outcome: "ok", attempts: 2 });
      expect(car.messages("handshake"), mode).toHaveLength(2);
      expect(car.executed, mode).toHaveLength(1);
    }
  });

  it("a new handshake after a sync fault never goes back below a counter already spent", async () => {
    // The car turns the message away without moving its counter, then reports its old counter (6).
    const { car, client, store, deadline } = rig({ invalidSignatureOnce: "none", desyncCounterJump: 0 });
    expect(await client.send(cmd("honk"), deadline)).toMatchObject({ outcome: "ok", attempts: 2 });
    const [first, second] = car.messages("command");
    expect(first.counter).toBe(7);
    expect(second.counter).toBe(8);
    expect(store.peek(3)?.counter).toBe(8);
  });

  it("INCORRECT_EPOCH after the car restarts: takes the new epoch from the reply and succeeds", async () => {
    const { car, client, store, deadline } = rig();
    await client.handshake(2, deadline);
    car.knobs.epochChange = true;
    expect(await client.send(cmd("lock"), deadline)).toMatchObject({ outcome: "ok", attempts: 2 });
    expect(car.messages("handshake")).toHaveLength(1);
    expect(hex(store.peek(2)!.epoch)).toBe(hex(car.state(2).epoch));
  });

  it("a 500 after the car ran a toggling command: maybe, never sent again", async () => {
    const { car, client, deadline } = rig({ serverError: true });
    const r = await client.send(cmd("honk"), deadline);
    expect(r).toMatchObject({ outcome: "maybe", attempts: 1 });
    expect(r.detail).toMatch(/may or may not have run/);
    expect(car.executed).toHaveLength(1);
    expect(car.messages("command")).toHaveLength(1);
  });

  it("an answer that fails decryption: maybe, never sent again", async () => {
    const { car, client, deadline } = rig({ tamperResponse: true });
    expect(await client.send(cmd("trunk_open"), deadline)).toMatchObject({ outcome: "maybe", attempts: 1 });
    expect(car.messages("command")).toHaveLength(1);
  });

  it("a car that stays busy: three messages, then an error saying it didn't run", async () => {
    const { car, client, sleeps, deadline } = rig({ alwaysBusy: true });
    const r = await client.send(cmd("honk"), deadline);
    expect(r).toMatchObject({ outcome: "error", attempts: 3 });
    expect(r.detail).toMatch(/busy.*didn't run/);
    expect(car.messages("command")).toHaveLength(3);
    expect(sleeps).toEqual([1_000, 1_000]);
  });

  it("an unreachable server (transport retry) is tried again; a handshake is too", async () => {
    let calls = 0;
    const { car, client, sleeps, deadline } = rig({}, {
      wrap: (c) => ({ send: async (b, o) => (++calls === 1 ? { kind: "retry", detail: "Couldn't reach Tesla's server" } : c.send(b, o)) }),
    });
    expect(await client.send(cmd("lock"), deadline)).toMatchObject({ outcome: "ok", attempts: 1 });
    expect(sleeps).toEqual([1_000]);
    expect(car.messages("handshake")).toHaveLength(1);
  });
});

describe("client: never resends a command that may have run", () => {
  const F = um.MessageFault_E;
  /** FleetTransport in front of the fake car, so Fleet API's statuses are what the client reads. */
  const fleet = (car: FakeCar, statuses: number[], fetchFn: typeof fetch = fleetFetchFor(car)) =>
    new FleetTransport({ vin: TEST_VIN, region: "na", tokens: { validAccessToken: async () => "t", forceRefresh: async () => "t" }, onRequest: (s) => statuses.push(s), fetchFn });

  it("TIMEOUT after the car ran it: maybe, sent once, toggling or not", async () => {
    for (const name of ["honk", "trunk_open", "lock"] as const) {
      const { car, client, sleeps, deadline } = rig({ timeoutAfterRunOnce: true });
      expect(await client.send(cmd(name), deadline), name).toEqual({
        outcome: "maybe", detail: "A part of the car didn't respond in time, so the command may or may not have run.", method: "hmac", attempts: 1,
      });
      expect(car.executed, name).toHaveLength(1);
      expect(car.messages("command"), name).toHaveLength(1);
      expect(sleeps, name).toEqual([]);
    }
  });

  it("Tesla's server timing out (408) after the car ran it: maybe, sent once, toggling or not", async () => {
    for (const name of ["honk", "trunk_open", "lock", "climate_on"] as const) {
      const statuses: number[] = [];
      const { car, client, sleeps, deadline } = rig({ relayTimeoutAfterRunOnce: true }, { wrap: (c) => fleet(c, statuses) });
      expect(await client.send(cmd(name), deadline), name).toEqual({
        outcome: "maybe", detail: "Tesla's server timed out waiting for the car, so the command may or may not have run.", method: "hmac", attempts: 1,
      });
      expect(statuses, name).toEqual([200, 408]); // handshake, command
      expect(car.executed, name).toHaveLength(1);
      expect(car.messages("command"), name).toHaveLength(1);
      expect(sleeps, name).toEqual([]);
    }
  });

  it("a 408 that delivered the command, from a fetch in front of Fleet API: maybe, sent once", async () => {
    const statuses: number[] = [];
    const { car, client, deadline } = rig({}, {
      wrap: (c) => {
        const toCar = fleetFetchFor(c);
        // Every POST reaches the car; the second one (the command, after the handshake) is
        // answered 408 instead of with the car's reply.
        const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
          const res = await toCar(input, init);
          return statuses.length === 1 ? Response.json({ response: null, error: "timeout", error_description: "" }, { status: 408 }) : res;
        }) as typeof fetch;
        return fleet(c, statuses, fetchFn);
      },
    });
    expect(await client.send(cmd("frunk_open"), deadline)).toMatchObject({ outcome: "maybe", attempts: 1 });
    expect(statuses).toEqual([200, 408]);
    expect(car.executed).toHaveLength(1);
  });

  it("INTERNAL: a command that doesn't toggle is sent again; one that toggles ends as maybe, sent once", async () => {
    const lock = rig({ internalOnce: true });
    expect(await lock.client.send(cmd("lock"), lock.deadline)).toEqual({ outcome: "ok", detail: "", method: "hmac", attempts: 2 });
    expect(lock.car.executed).toHaveLength(1);
    expect(lock.car.messages("command")).toHaveLength(2);
    expect(lock.sleeps).toEqual([1_000]);
    for (const name of ["honk", "trunk_open", "flash_lights", "frunk_open"] as const) {
      const t = rig({ internalOnce: true });
      expect(await t.client.send(cmd(name), t.deadline), name).toEqual({
        outcome: "maybe", detail: "The car had an internal error, so the command may or may not have run.", method: "hmac", attempts: 1,
      });
      expect(t.car.executed, name).toHaveLength(0);
      expect(t.car.messages("command"), name).toHaveLength(1);
      expect(t.sleeps, name).toEqual([]);
    }
  });

  it("after INTERNAL, a command that doesn't toggle never ends by saying it didn't run", async () => {
    const { car, client, deadline } = rig({ internalOnce: true, alwaysBusy: true });
    expect(await client.send(cmd("lock"), deadline)).toEqual({
      outcome: "maybe", detail: "The car had an internal error, so the command may or may not have run.", method: "hmac", attempts: 3,
    });
    expect(car.messages("command")).toHaveLength(3);
  });

  it("a command that toggles is still sent again when the car verifiably didn't act", async () => {
    const wait = rig({ vcsecWaitOnce: true });
    expect(await wait.client.send(cmd("trunk_open"), wait.deadline)).toMatchObject({ outcome: "ok", attempts: 2 });
    expect(wait.car.executed).toHaveLength(1);
    const counter = rig({ invalidSignatureOnce: "none" });
    expect(await counter.client.send(cmd("frunk_open"), counter.deadline)).toMatchObject({ outcome: "ok", attempts: 2 });
    expect(counter.car.executed).toHaveLength(1);
    // A connection to Tesla's server that never opened sent nothing.
    let commands = 0;
    const offline = rig({}, {
      wrap: (c) => ({
        send: async (b, o) => (fromBinary(um.RoutableMessageSchema, b).payload.case === "protobufMessageAsBytes" && ++commands === 1
          ? { kind: "retry", detail: "Couldn't reach Tesla's server" }
          : c.send(b, o)),
      }),
    });
    expect(await offline.client.send(cmd("honk"), offline.deadline)).toMatchObject({ outcome: "ok", attempts: 2 });
    expect(offline.car.executed).toHaveLength(1);
  });

  it("a handshake is still sent again after TIMEOUT, INTERNAL or BUSY: it changes nothing on the car", async () => {
    for (const fault of [F.MESSAGEFAULT_ERROR_TIMEOUT, F.MESSAGEFAULT_ERROR_INTERNAL, F.MESSAGEFAULT_ERROR_BUSY]) {
      const { car, client, sleeps, deadline } = rig({ handshakeFaultOnce: fault });
      expect(await client.handshake(2, deadline), String(fault)).toMatchObject({ ok: true });
      expect(car.messages("handshake"), String(fault)).toHaveLength(2);
      expect(sleeps, String(fault)).toEqual([1_000]);
    }
    const honk = rig({ handshakeFaultOnce: F.MESSAGEFAULT_ERROR_TIMEOUT });
    expect(await honk.client.send(cmd("honk"), honk.deadline)).toMatchObject({ outcome: "ok", attempts: 1 });
    expect(honk.car.messages("handshake")).toHaveLength(2);
    expect(honk.car.executed).toHaveLength(1);
  });

  it("a handshake is still sent again after Tesla's server times out waiting for the car (408)", async () => {
    const statuses: number[] = [];
    const { car, client, sleeps, deadline } = rig({}, {
      wrap: (c) => {
        const toCar = fleetFetchFor(c);
        // The first handshake reaches the car, but Tesla's server answers 408 instead of its reply.
        const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
          const res = await toCar(input, init);
          return statuses.length === 0 ? Response.json({ response: null, error: "timeout", error_description: "" }, { status: 408 }) : res;
        }) as typeof fetch;
        return fleet(c, statuses, fetchFn);
      },
    });
    expect(await client.send(cmd("trunk_open"), deadline)).toMatchObject({ outcome: "ok", attempts: 1 });
    expect(statuses).toEqual([408, 200, 200]); // handshake, handshake again, command
    expect(car.messages("handshake")).toHaveLength(2);
    expect(car.executed).toHaveLength(1);
    expect(sleeps).toEqual([1_000]);
  });
});

describe("client: how a command can end", () => {
  it("not paired at the handshake: nothing is sent", async () => {
    const { car, client, deadline } = rig({ notPaired: true });
    const r = await client.send(cmd("lock"), deadline);
    expect(r).toMatchObject({ outcome: "not_paired", attempts: 0 });
    expect(r.detail).toMatch(/pairing link/);
    expect(car.messages("command")).toHaveLength(0);
  });

  it("not paired at the command (UNKNOWN_KEY_ID)", async () => {
    const { car, client, deadline } = rig();
    await client.handshake(3, deadline);
    car.knobs.notPaired = true;
    expect(await client.send(cmd("honk"), deadline)).toMatchObject({ outcome: "not_paired", attempts: 1 });
    expect(car.executed).toHaveLength(0);
  });

  it("asleep: reported, not woken", async () => {
    const { car, client, deadline } = rig({ asleep: true });
    expect(await client.send(cmd("climate_on"), deadline)).toMatchObject({ outcome: "asleep", attempts: 0 });
    expect(car.executed).toHaveLength(0);
  });

  it("the car refuses: failed, with its reason", async () => {
    const vcsec = rig({ domainFailure: "VEHICLE_NOT_IN_PARK" });
    expect(await vcsec.client.send(cmd("trunk_open"), vcsec.deadline)).toEqual({ outcome: "failed", detail: "The car refused: the car isn't in Park.", method: "hmac", attempts: 1 });
    const info = rig({ domainFailure: "already_set" });
    expect(await info.client.send(cmd("climate_on"), info.deadline)).toMatchObject({ outcome: "failed", detail: "The car refused: already_set." });
    expect(vcsec.car.executed.length + info.car.executed.length).toBe(0);
  });

  it("older firmware's unencrypted answer is accepted, and noted", async () => {
    const { car, client, deadline } = rig({ unencryptedResponses: true });
    const r = await client.send(cmd("lock"), deadline);
    expect(r.outcome).toBe("ok");
    expect(r.detail).toMatch(/wasn't encrypted/);
    expect(car.executed).toHaveLength(1);
  });

  it("Tesla's refusals: forbidden and rate-limited are refused, 422 is an error, a lost handshake changed nothing", async () => {
    const run = async (result: TransportResult) => {
      const { client, deadline } = rig({}, { wrap: () => ({ send: async () => result }) });
      return client.send(cmd("lock"), deadline);
    };
    const forbidden = await run({ kind: "forbidden", detail: "Tesla refused it (403)" });
    expect(forbidden.outcome).toBe("refused");
    expect(forbidden.detail).toMatch(/Grant control access/);
    expect((await run({ kind: "rate_limited" })).outcome).toBe("refused");
    expect(await run({ kind: "not_supported" })).toMatchObject({ outcome: "error", detail: expect.stringContaining("doesn't support signed commands") });
    expect(await run({ kind: "maybe", detail: "Tesla's server answered 500" })).toMatchObject({ outcome: "error", detail: expect.stringContaining("Nothing was changed") });
  });

  it("a session whose counter ran out is replaced by a new handshake", async () => {
    const { car, client, store, deadline } = rig();
    await store.put({ domain: 2, vehiclePublicKey: car.key.publicKey, epoch: Buffer.alloc(16, 1), counter: 0xffffffff, timeZeroMs: T, setTime: 0, supportsDetached: false });
    expect(await client.send(cmd("lock"), deadline)).toMatchObject({ outcome: "ok", attempts: 1 });
    expect(car.messages("handshake")).toHaveLength(1);
    const exhausted = rig({}, { counter: 0xffffffff });
    expect(await exhausted.client.send(cmd("lock"), exhausted.deadline)).toMatchObject({ outcome: "error", detail: expect.stringContaining("run out") });
  });

  it("goes through Fleet API's HTTP layer too (FleetTransport in front of the car)", async () => {
    const car = new FakeCar({ pairedKey: app.publicKey });
    const statuses: number[] = [];
    const transport = new FleetTransport({ vin: TEST_VIN, region: "na", tokens: { validAccessToken: async () => "t", forceRefresh: async () => "t" }, onRequest: (s) => statuses.push(s), fetchFn: fleetFetchFor(car) });
    const client = new CommandClient({ vin: TEST_VIN, appKey: app, store: new MemorySessionStore(), transport });
    expect(await client.send(cmd("lock"), Date.now() + 20_000)).toMatchObject({ outcome: "ok", attempts: 1 });
    expect(statuses).toEqual([200, 200]); // VCSEC handshake, lock
    car.knobs.serverError = true;
    expect(await client.send(cmd("honk"), Date.now() + 20_000)).toMatchObject({ outcome: "maybe", attempts: 1 });
    expect(statuses).toEqual([200, 200, 200, 500]); // a handshake with Infotainment first
    car.knobs.serverError = false;
    car.knobs.asleep = true;
    expect((await client.send(cmd("lock"), Date.now() + 20_000)).outcome).toBe("asleep");
    expect(car.executed).toHaveLength(2);
  });
});

describe("client: the deadline", () => {
  it("is respected: no retry that can't finish in time", async () => {
    const { car, client, clock } = rig({ alwaysBusy: true });
    const r = await client.send(cmd("honk"), clock.t + 3_500);
    // 3.5 s: one attempt, a 1 s wait, a second with 2.5 s left; a third wouldn't have 2 s.
    expect(r).toMatchObject({ outcome: "error", attempts: 2 });
    const [first, second] = car.messages("command");
    expect(first.expiresAt! - first.clock).toBe(3);
    expect(second.expiresAt! - second.clock).toBe(2);
  });

  it("nothing is sent with less than 2 s left, or after it has passed", async () => {
    for (const left of [1_500, -1]) {
      const { car, client, clock } = rig();
      expect(await client.send(cmd("lock"), clock.t + left)).toMatchObject({ outcome: "error", attempts: 0 });
      expect(car.received).toHaveLength(0);
    }
  });
});

// ---- the spec's envelopes, built by the client ----

const V = H("04c7a1f47138486aa4729971494878d33b1a24e39571f748a6e16c5955b3d877d3a6aaa0e955166474af5d32c410f439a2234137ad1bb085fd4e8813c958f11d97");
const EPOCH = H("4c463f9cc0d3d26906e982ed224adde6");
const ROUTING = H("2c907bd76c640d360b3027dc7404efde");
const DOC_UUID = H("58406580528b6a5301391800b4fe9b99");
const NONCE = H("dbf79447fa156674dae1caed");
const HANDSHAKE_UUID = H("1588d5a30eabc6f8fc9a951b11f6fd11");
const HANDSHAKE_REQUEST = "320208033a1212102c907bd76c640d360b3027dc7404efde72430a4104b2b6bc68c2da0665ce656815594996c62394edd8bea905fe781a754fe6a845a714330902f225e9269d466e05b349981fda9d85cc23c6fb444aa73b629105dc6e9a03101588d5a30eabc6f8fc9a951b11f6fd11";
const HANDSHAKE_REPLY = "321212102c907bd76c640d360b3027dc7404efde3a0208036a2432220a20996c1fe38331be138f8039c194b14db2198846ed7d8251e6749284d7b32ea0027a5c0806124104c7a1f47138486aa4729971494878d33b1a24e39571f748a6e16c5955b3d877d3a6aaa0e955166474af5d32c410f439a2234137ad1bb085fd4e8813c958f11d971a104c463f9cc0d3d26906e982ed224adde6255a0a00009203101588d5a30eabc6f8fc9a951b11f6fd11";
const HMAC_INFOTAINMENT = "320208033a1212102c907bd76c640d360b3027dc7404efde52061204520208016a82010a430a4104b2b6bc68c2da0665ce656815594996c62394edd8bea905fe781a754fe6a845a714330902f225e9269d466e05b349981fda9d85cc23c6fb444aa73b629105dc6e423b0a104c463f9cc0d3d26906e982ed224adde610071d5f0a00002220f3c24554a00e42160e6acef6dd4f1c8ef9c30ed6391ec818d75663bee00a47f09a031058406580528b6a5301391800b4fe9b99a00302";
const HMAC_VCSEC_LOCK = "320208023a1212102c907bd76c640d360b3027dc7404efde520210016a82010a430a4104b2b6bc68c2da0665ce656815594996c62394edd8bea905fe781a754fe6a845a714330902f225e9269d466e05b349981fda9d85cc23c6fb444aa73b629105dc6e423b0a104c463f9cc0d3d26906e982ed224adde610071d5f0a00002220973e5c92ebf2aef03be284a58d991df9ffdefd62b4fd3695084b4568d027ba299a031058406580528b6a5301391800b4fe9b99a00302";
const DETACHED_INFOTAINMENT = "320208033a1212102c907bd76c640d360b3027dc7404efde520222066a740a430a4104b2b6bc68c2da0665ce656815594996c62394edd8bea905fe781a754fe6a845a714330902f225e9269d466e05b349981fda9d85cc23c6fb444aa73b629105dc6e522d0a0cdbf79447fa156674dae1caed10071d5f0a0000221031eadeb53dcae49f1b46daff5eec1aa52a04120252009a031058406580528b6a5301391800b4fe9b99a00302";
const RESPONSE = "321212102c907bd76c640d360b3027dc7404efde3a020803520210076a244a220a0cdbf79447fa156674dae1caed10011a100aa00d4b6c1c57d3b67c32db43550cc792031058406580528b6a5301391800b4fe9b99";

/** The doc's session (§9.2): counter 6, clock 2650 at T. */
const docSession = (domain: 2 | 3, supportsDetached = false): SessionState => ({ domain, vehiclePublicKey: V, epoch: EPOCH, counter: 6, timeZeroMs: T - 2_650_000, setTime: 2650, supportsDetached });
const queue = (...items: Buffer[]) => (n: number) => {
  const next = items.shift();
  if (!next || next.length !== n) throw new Error(`random queue: wanted ${n} bytes`);
  return next;
};
/** Sends through a transport that records the message and answers `answer`. */
async function capture(store: SessionStore, random: (n: number) => Uint8Array, run: (c: CommandClient) => Promise<unknown>, answer: TransportResult = { kind: "maybe", detail: "test" }) {
  const sent: Uint8Array[] = [];
  const client = new CommandClient({ vin: TEST_VIN, appKey: app, store, now: () => T, randomBytes: random, sleep: async () => undefined, transport: { send: async (b) => { sent.push(b); return answer; } } });
  const result = await run(client);
  return { sent, result };
}

describe("client: the spec's envelopes, reproduced (§3.1, §9.2, §9.4)", () => {
  it("hand-shakes with the doc's request and accepts the doc's reply", async () => {
    const store = new MemorySessionStore();
    const { sent, result } = await capture(store, queue(ROUTING, HANDSHAKE_UUID), (c) => c.handshake(3, T + 5_000), { kind: "reply", bytes: H(HANDSHAKE_REPLY) });
    expect(canonical(sent[0])).toBe(canonical(H(HANDSHAKE_REQUEST)));
    expect(result).toMatchObject({ ok: true, session: { counter: 6, setTime: 2650 } });
    expect(hex(store.peek(3)!.epoch)).toBe(hex(EPOCH));
  });

  it("HMAC, Infotainment, climate on: the §9.4 envelope (counter 7, expires 2655, flags 2)", async () => {
    const store = new MemorySessionStore();
    await store.put(docSession(3));
    const { sent, result } = await capture(store, queue(ROUTING, DOC_UUID), (c) => c.send(cmd("climate_on"), T + 5_000));
    expect(canonical(sent[0])).toBe(canonical(H(HMAC_INFOTAINMENT)));
    expect(result).toMatchObject({ outcome: "maybe", method: "hmac", attempts: 1 });
  });

  it("HMAC, VCSEC lock: the §9.4 envelope", async () => {
    const store = new MemorySessionStore();
    await store.put(docSession(2));
    const { sent } = await capture(store, queue(ROUTING, DOC_UUID), (c) => c.send(cmd("lock"), T + 5_000));
    expect(canonical(sent[0])).toBe(canonical(H(HMAC_VCSEC_LOCK)));
  });

  it("detached, Infotainment, climate on: the §9.4 envelope (prefix 12025200, ciphertext 2206)", async () => {
    const store = new MemorySessionStore();
    await store.put(docSession(3, true));
    const { sent, result } = await capture(store, queue(ROUTING, DOC_UUID, NONCE), (c) => c.send(cmd("climate_on"), T + 5_000));
    expect(canonical(sent[0])).toBe(canonical(H(DETACHED_INFOTAINMENT)));
    expect((result as CommandResult).method).toBe("detached");
  });
});

describe("client: reading replies (§5)", () => {
  const sentMsg = { domain: 3 as const, routingAddress: ROUTING, uuid: DOC_UUID };
  const ctx = { app, vin: TEST_VIN, session: { ...docSession(3), counter: 7 }, sent: sentMsg, requestId: H("05c228e0ff64991481db3a7bbc133696c5"), timing: { sentAtMs: T, receivedAtMs: T + 300 } };
  const reply = (status?: { fault?: number; op?: number }) => create(um.RoutableMessageSchema, {
    toDestination: { subDestination: { case: "routingAddress", value: ROUTING } },
    fromDestination: { subDestination: { case: "domain", value: 3 } },
    requestUuid: DOC_UUID,
    ...(status ? { signedMessageStatus: { operationStatus: status.op ?? um.OperationStatus_E.OPERATIONSTATUS_ERROR, signedMessageFault: status.fault ?? 0 } } : {}),
  });

  it("decrypts the §9.4 response with the request's id, and nothing else", () => {
    const r = readCommandReply(decodeReply(H(RESPONSE))!, ctx);
    expect(r.verdict).toEqual({ kind: "done", outcome: "ok", detail: "" });
    expect(hex(r.plaintext!)).toBe("3a00");
    const wrongId = Buffer.from(ctx.requestId);
    wrongId[3] ^= 1;
    expect(readCommandReply(decodeReply(H(RESPONSE))!, { ...ctx, requestId: wrongId }).verdict).toMatchObject({ kind: "done", outcome: "maybe" });
  });

  it("an answer for another request may still mean it ran: maybe", () => {
    expect(readCommandReply(decodeReply(H(RESPONSE))!, { ...ctx, sent: { ...sentMsg, uuid: H("00".repeat(16)) } }).verdict).toMatchObject({ kind: "done", outcome: "maybe" });
  });

  it("sorts every fault: retry, resync, not paired, maybe or error", () => {
    const F = um.MessageFault_E;
    const verdict = (fault: number) => readCommandReply(reply({ fault }), ctx).verdict;
    // BUSY: the car didn't act. INTERNAL: retried, but it may have acted (send() won't resend a
    // command that toggles). TIMEOUT: a part of the car may have acted, so it is never resent.
    expect(verdict(F.MESSAGEFAULT_ERROR_BUSY)).toEqual({ kind: "retry", reason: "the car was busy", rehandshake: false, didNotRun: true });
    expect(verdict(F.MESSAGEFAULT_ERROR_INTERNAL)).toEqual({ kind: "retry", reason: "the car had an internal error", rehandshake: false, didNotRun: false });
    expect(verdict(F.MESSAGEFAULT_ERROR_TIMEOUT)).toEqual({ kind: "done", outcome: "maybe", detail: "A part of the car didn't respond in time, so the command may or may not have run." });
    for (const f of [F.MESSAGEFAULT_ERROR_INVALID_SIGNATURE, F.MESSAGEFAULT_ERROR_INVALID_TOKEN_OR_COUNTER, F.MESSAGEFAULT_ERROR_INCORRECT_EPOCH, F.MESSAGEFAULT_ERROR_TIME_EXPIRED, F.MESSAGEFAULT_ERROR_TIME_TO_LIVE_TOO_LONG]) {
      // Turned away while checking the message, so it didn't run; no session info came with it.
      expect(verdict(f)).toMatchObject({ kind: "retry", rehandshake: true, didNotRun: true });
    }
    expect(verdict(F.MESSAGEFAULT_ERROR_UNKNOWN_KEY_ID)).toMatchObject({ kind: "done", outcome: "not_paired" });
    expect(verdict(F.MESSAGEFAULT_ERROR_RESPONSE_MTU_EXCEEDED)).toMatchObject({ kind: "done", outcome: "maybe" });
    expect(verdict(F.MESSAGEFAULT_ERROR_REPEATED_COUNTER)).toMatchObject({ kind: "done", outcome: "maybe" });
    expect(verdict(F.MESSAGEFAULT_ERROR_INSUFFICIENT_PRIVILEGES)).toEqual({ kind: "done", outcome: "error", detail: "The car turned the command away: TeslaLink's key isn't allowed to do that on this car." });
    expect(verdict(F.MESSAGEFAULT_ERROR_REMOTE_ACCESS_DISABLED)).toMatchObject({ kind: "done", outcome: "error", detail: expect.stringContaining("remote access is turned off") });
    expect(verdict(99)).toMatchObject({ kind: "done", outcome: "error", detail: expect.stringContaining("fault 99") });
  });

  it("operation status: WAIT is retried, an unknown one is an error, ERROR without a fault reads the answer", () => {
    expect(readCommandReply(reply({ op: um.OperationStatus_E.OPERATIONSTATUS_WAIT }), ctx).verdict).toMatchObject({ kind: "retry", rehandshake: false, didNotRun: true });
    expect(readCommandReply(reply({ op: 7 }), ctx).verdict).toMatchObject({ kind: "done", outcome: "error" });
    // No payload and no encryption: Infotainment's empty answer is success, noted as unencrypted.
    expect(readCommandReply(reply({ op: um.OperationStatus_E.OPERATIONSTATUS_ERROR }), ctx).verdict).toMatchObject({ kind: "done", outcome: "ok", detail: expect.stringContaining("wasn't encrypted") });
  });
});

describe("fake car: Tesla's TestSlidingWindow (§9.5)", () => {
  it("matches every row from counter 100, window 0x21", () => {
    const rows: [number, number, bigint, boolean][] = [
      [101, 101, 0x43n, true], [103, 103, 0x10cn, true], [500, 500, 0n, true], [98, 100, 0x23n, true],
      [99, 100, 0x21n, false], [3, 100, 0x21n, false], [100, 100, 0x21n, false],
    ];
    for (const [next, counter, window, ok] of rows) expect(updateSlidingWindow(100, 0x21n, next), String(next)).toEqual({ counter, window, ok });
  });
});
