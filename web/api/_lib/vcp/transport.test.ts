// Ported from teslamotors/vehicle-command pkg/connector/inet/inet.go (SendFleetAPICommand, HTTPError)
// @ f7be19ab (Apache-2.0); modified: translated to TypeScript for TeslaLink.
//
// FleetTransport against a scripted fetch: the request it makes (spec §7.1) and every row of the
// status table (§7.2), with the 401 refresh, the 421 host switch and its allowlist, the 100 000-byte
// cap, timeouts, network errors and the per-request billing callback.

import { describe, expect, it } from "vitest";
import { FleetTransport, MAX_RESPONSE_BYTES, type FleetTransportOptions } from "./transport.js";

const VIN = "5YJ30123456789ABC";
const NA = "https://fleet-api.prd.na.vn.cloud.tesla.com";
const MESSAGE = Buffer.from("320208033a1212102c907bd76c640d360b3027dc7404efde", "hex");
const REPLY = Buffer.from("321212102c907bd76c640d360b3027dc7404efde3a020803", "hex");

type Call = { url: string; init: RequestInit };
type Script = (call: Call, n: number) => Response | Promise<Response>;

/** A transport whose fetch answers from `script`, with tokens "tok1" (and "tok2" after a refresh). */
function setup(script: Script, o: Partial<FleetTransportOptions> & { refreshFails?: unknown; tokenFails?: unknown } = {}) {
  const calls: Call[] = [];
  const statuses: number[] = [];
  const refreshes = { count: 0 };
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call = { url: String(input), init: init ?? {} };
    calls.push(call);
    return script(call, calls.length);
  }) as typeof fetch;
  const transport = new FleetTransport({
    vin: VIN,
    region: "na",
    tokens: {
      validAccessToken: async () => { if (o.tokenFails) throw o.tokenFails; return "tok1"; },
      forceRefresh: async () => { refreshes.count++; if (o.refreshFails) throw o.refreshFails; return "tok2"; },
    },
    onRequest: (s) => statuses.push(s),
    fetchFn,
    ...o,
  });
  return { transport, calls, statuses, refreshes };
}

const signal = () => new AbortController().signal;
const ok = () => Response.json({ response: REPLY.toString("base64") });
const status = (code: number, body: unknown = "") => new Response(typeof body === "string" ? body : JSON.stringify(body), { status: code });
const header = (c: Call, name: string) => new Headers(c.init.headers).get(name);
/** A fetch that never answers, rejecting like undici when its signal aborts. */
const hang: Script = (c) => new Promise<Response>((_resolve, reject) => {
  const s = c.init.signal;
  s?.addEventListener("abort", () => reject(s.reason));
});

describe("FleetTransport: the request (§7.1)", () => {
  it("POSTs the base64 message to signed_command with the VIN, bearer token and JSON headers", async () => {
    const { transport, calls, statuses } = setup(ok);
    const r = await transport.send(MESSAGE, { signal: signal() });
    expect(r.kind).toBe("reply");
    if (r.kind === "reply") expect(Buffer.from(r.bytes).toString("hex")).toBe(REPLY.toString("hex"));
    expect(calls).toHaveLength(1);
    const [c] = calls;
    expect(c.url).toBe(`${NA}/api/1/vehicles/${VIN}/signed_command`);
    expect(c.init.method).toBe("POST");
    expect(c.init.redirect).toBe("manual");
    expect(JSON.parse(String(c.init.body))).toEqual({ routable_message: MESSAGE.toString("base64") });
    expect(header(c, "authorization")).toBe("Bearer tok1");
    expect(header(c, "content-type")).toBe("application/json");
    expect(header(c, "accept")).toBe("*/*");
    expect(header(c, "user-agent")).toMatch(/^TeslaLink\//);
    expect(statuses).toEqual([200]);
  });

  it("uses the account's region", async () => {
    const { transport, calls } = setup(ok, { region: "eu" });
    await transport.send(MESSAGE, { signal: signal() });
    expect(calls[0].url.startsWith("https://fleet-api.prd.eu.vn.cloud.tesla.com/")).toBe(true);
  });
});

describe("FleetTransport: status table (§7.2)", () => {
  it("401: refreshes the token once and sends the same bytes again", async () => {
    const { transport, calls, statuses, refreshes } = setup((_c, n) => (n === 1 ? status(401) : ok()));
    expect((await transport.send(MESSAGE, { signal: signal() })).kind).toBe("reply");
    expect(refreshes.count).toBe(1);
    expect(calls.map((c) => header(c, "authorization"))).toEqual(["Bearer tok1", "Bearer tok2"]);
    expect(calls[1].init.body).toBe(calls[0].init.body);
    expect(statuses).toEqual([401, 200]);
  });

  it("401 twice: stops after one refresh", async () => {
    const { transport, calls, refreshes } = setup(() => status(401));
    const r = await transport.send(MESSAGE, { signal: signal() });
    expect(r).toMatchObject({ kind: "error", detail: expect.stringContaining("Sign in again") });
    expect(refreshes.count).toBe(1);
    expect(calls).toHaveLength(2);
  });

  it("a token that can't be had or refreshed is an error result, not a throw", async () => {
    const expired = Object.assign(new Error("This Tesla account isn't signed in."), { code: "token_expired" });
    const a = setup(ok, { tokenFails: expired });
    expect(await a.transport.send(MESSAGE, { signal: signal() })).toMatchObject({ kind: "error", detail: expect.stringContaining("signing in again") });
    expect(a.calls).toHaveLength(0);
    const b = setup(() => status(401), { refreshFails: new Error("network") });
    expect(await b.transport.send(MESSAGE, { signal: signal() })).toMatchObject({ kind: "error", detail: expect.stringContaining("access token") });
  });

  it("403: forbidden, with Tesla's reason", async () => {
    const { transport } = setup(() => status(403, { error: "missing scopes", error_description: "vehicle_cmds" }));
    expect(await transport.send(MESSAGE, { signal: signal() })).toEqual({ kind: "forbidden", detail: "Tesla refused it (403): missing scopes: vehicle_cmds" });
  });

  it("408 'vehicle is offline': asleep; any other 408: relay_timeout (it may have reached the car), sent once", async () => {
    const a = setup(() => status(408, { response: null, error: "vehicle is offline or asleep" }));
    expect(await a.transport.send(MESSAGE, { signal: signal() })).toEqual({ kind: "asleep" });
    const b = setup(() => status(408, { error: "timeout" }));
    expect(await b.transport.send(MESSAGE, { signal: signal() })).toEqual({ kind: "relay_timeout", detail: "Tesla's server timed out waiting for the car" });
    expect(b.calls).toHaveLength(1);
    expect(b.statuses).toEqual([408]);
  });

  it("421: follows Tesla's named host once, resends, and keeps using it", async () => {
    const body = { response: null, error: "user out of region, use base URL: https://fleet-api.prd.eu.vn.cloud.tesla.com, see https://developer.tesla.com", error_description: "" };
    const { transport, calls } = setup((_c, n) => (n === 1 ? status(421, body) : ok()));
    expect((await transport.send(MESSAGE, { signal: signal() })).kind).toBe("reply");
    expect(calls.map((c) => new URL(c.url).host)).toEqual(["fleet-api.prd.na.vn.cloud.tesla.com", "fleet-api.prd.eu.vn.cloud.tesla.com"]);
    expect(calls[1].init.body).toBe(calls[0].init.body);
    expect(transport.baseUrl).toBe("https://fleet-api.prd.eu.vn.cloud.tesla.com");
    await transport.send(MESSAGE, { signal: signal() });
    expect(new URL(calls[2].url).host).toBe("fleet-api.prd.eu.vn.cloud.tesla.com");
  });

  it("421: never follows a host that isn't Tesla's", async () => {
    for (const named of [
      "https://evil.example.com",
      "https://fleet-api.prd.na.vn.cloud.tesla.com.evil.com",
      "https://tesla.com",
      "https://evil.com/.tesla.com",
      "https://user@fleet-api.prd.eu.vn.cloud.tesla.com",
      "http://fleet-api.prd.eu.vn.cloud.tesla.com",
      "https://fleet-api..tesla.com",
    ]) {
      const { transport, calls } = setup(() => status(421, { error: `user out of region, use base URL: ${named}` }));
      const r = await transport.send(MESSAGE, { signal: signal() });
      expect(r.kind, named).toBe("error");
      expect(calls, named).toHaveLength(1);
      expect(transport.baseUrl).toBe(NA);
    }
  });

  it("421 again after switching: stops", async () => {
    const body = { error: "user out of region, use base URL: https://fleet-api.prd.eu.vn.cloud.tesla.com" };
    const { transport, calls } = setup(() => status(421, body));
    expect((await transport.send(MESSAGE, { signal: signal() })).kind).toBe("error");
    expect(calls).toHaveLength(2);
  });

  it("422: not supported; 429: rate limited; 503: asleep", async () => {
    expect(await setup(() => status(422)).transport.send(MESSAGE, { signal: signal() })).toEqual({ kind: "not_supported" });
    expect(await setup(() => status(429)).transport.send(MESSAGE, { signal: signal() })).toEqual({ kind: "rate_limited" });
    expect(await setup(() => status(503)).transport.send(MESSAGE, { signal: signal() })).toEqual({ kind: "asleep" });
  });

  it("500, 502, 504 (and other 5xx, and odd 2xx): maybe, sent once", async () => {
    for (const code of [500, 502, 504, 501, 201]) {
      const { transport, calls, statuses } = setup(() => status(code));
      expect((await transport.send(MESSAGE, { signal: signal() })).kind, String(code)).toBe("maybe");
      expect(calls).toHaveLength(1);
      expect(statuses).toEqual([code]);
    }
  });

  it("other 4xx and redirects: error", async () => {
    expect((await setup(() => status(404, { error: "not found" })).transport.send(MESSAGE, { signal: signal() }))).toEqual({ kind: "error", detail: "Tesla answered 404: not found" });
    expect((await setup(() => new Response(null, { status: 307, headers: { location: "https://elsewhere.example" } })).transport.send(MESSAGE, { signal: signal() })).kind).toBe("error");
  });
});

describe("FleetTransport: what may have reached the car", () => {
  it("a timeout is maybe (status 0 counted)", async () => {
    const { transport, statuses } = setup(hang, { timeoutMs: 30 });
    expect(await transport.send(MESSAGE, { signal: signal() })).toMatchObject({ kind: "maybe", detail: expect.stringContaining("didn't answer") });
    expect(statuses).toEqual([0]);
  });

  it("the caller's deadline passing mid-request is maybe", async () => {
    const { transport } = setup(hang);
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 20);
    expect((await transport.send(MESSAGE, { signal: ac.signal })).kind).toBe("maybe");
  });

  it("an already-passed deadline sends nothing", async () => {
    const { transport, calls, statuses } = setup(ok);
    const ac = new AbortController();
    ac.abort();
    expect((await transport.send(MESSAGE, { signal: ac.signal })).kind).toBe("error");
    expect(calls).toHaveLength(0);
    expect(statuses).toEqual([]);
  });

  it("a connection that never opened is retry; one that broke is maybe", async () => {
    const fail = (code?: string) => () => Promise.reject(Object.assign(new TypeError("fetch failed"), code ? { cause: Object.assign(new Error(code), { code }) } : {}));
    for (const code of ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT"]) {
      const { transport, statuses } = setup(fail(code));
      expect((await transport.send(MESSAGE, { signal: signal() })).kind, code).toBe("retry");
      expect(statuses).toEqual([0]);
    }
    for (const code of ["ECONNRESET", "UND_ERR_SOCKET", undefined]) {
      expect((await setup(fail(code)).transport.send(MESSAGE, { signal: signal() })).kind, String(code)).toBe("maybe");
    }
  });

  it("a body over 100 000 bytes is maybe, whether declared or streamed; exactly 100 000 is read", async () => {
    const json = JSON.stringify({ response: REPLY.toString("base64") });
    const padded = (size: number) => json + " ".repeat(size - json.length);
    const streamed = (text: string) => () => new Response(new ReadableStream({
      start(c) { const b = Buffer.from(text); for (let i = 0; i < b.length; i += 8192) c.enqueue(b.subarray(i, i + 8192)); c.close(); },
    }), { status: 200 });
    expect((await setup(streamed(padded(MAX_RESPONSE_BYTES))).transport.send(MESSAGE, { signal: signal() })).kind).toBe("reply");
    expect(await setup(streamed(padded(MAX_RESPONSE_BYTES + 1))).transport.send(MESSAGE, { signal: signal() })).toMatchObject({ kind: "maybe", detail: expect.stringContaining("longer than") });
    const declared = () => new Response("{}", { status: 200, headers: { "content-length": String(MAX_RESPONSE_BYTES + 1) } });
    expect((await setup(declared).transport.send(MESSAGE, { signal: signal() })).kind).toBe("maybe");
  });

  it("a 200 without the car's reply in it is maybe", async () => {
    for (const body of ["not json", JSON.stringify({ response: null }), JSON.stringify({ response: "!!notbase64!!" }), JSON.stringify({}), "null"]) {
      expect((await setup(() => new Response(body, { status: 200 })).transport.send(MESSAGE, { signal: signal() })).kind, body).toBe("maybe");
    }
  });
});
