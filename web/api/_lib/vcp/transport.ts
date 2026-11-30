// Ported from teslamotors/vehicle-command pkg/connector/inet/inet.go and pkg/connector/connector.go
// @ f7be19ab (Apache-2.0); modified: translated to TypeScript for TeslaLink.
//
// Carrying signed messages to the car through Fleet API: POST {base}/api/1/vehicles/{VIN}/signed_command
// with {"routable_message": base64}, and the car's answer comes back as {"response": base64}. A 200
// only means Tesla's server got an answer from the car; what the answer says is the client's to
// read (client.ts). Every other status is sorted here by whether the message could have reached
// the car (spec §7.2), because a command that may have run must never be sent again automatically.
// The access token never appears in a result or a log.

import { FLEET_API_BASE, type FleetRegion } from "../../../src/core/fleet/accounts.js";

/** What became of one message.
 *  reply: the car's answer (bytes of a RoutableMessage).
 *  asleep: the car is offline or asleep (408 "vehicle is offline", 503); nothing reached it.
 *  not_supported: 422, the car doesn't take signed commands.
 *  rate_limited: 429.
 *  forbidden: 403, usually a missing scope.
 *  maybe: the message may have reached the car (5xx, timeout, a broken or oversized answer).
 *  relay_timeout: 408 without "vehicle is offline": Tesla's server timed out waiting for the car,
 *    so the message may have been delivered and run. Safe to repeat only for a handshake.
 *  retry: it certainly didn't reach the car and trying again may work (the connection to Tesla's
 *    server never opened).
 *  error: it didn't reach the car, and trying again won't help. */
export type TransportResult =
  | { kind: "reply"; bytes: Uint8Array }
  | { kind: "asleep" }
  | { kind: "not_supported" }
  | { kind: "rate_limited" }
  | { kind: "forbidden"; detail: string }
  | { kind: "maybe"; detail: string }
  | { kind: "relay_timeout"; detail: string }
  | { kind: "retry"; detail: string }
  | { kind: "error"; detail: string };

export interface Transport {
  send(routableMessage: Uint8Array, opts: { signal: AbortSignal }): Promise<TransportResult>;
}

export interface FleetTransportOptions {
  /** The 17-character VIN (the signed_command path takes the VIN, not Fleet API's numeric id). */
  vin: string;
  region: FleetRegion;
  tokens: { validAccessToken(): Promise<string>; forceRefresh(): Promise<string> };
  /** Called once per HTTP request sent, with its status (0 when no status came back). */
  onRequest?: (status: number) => void;
  fetchFn?: typeof fetch;
  /** Per-POST timeout; 10 s unless a test shortens it. */
  timeoutMs?: number;
}

/** Go `MaxResponseLength`: a longer body is refused (and may have succeeded). */
export const MAX_RESPONSE_BYTES = 100_000;
const POST_TIMEOUT_MS = 10_000;
const USER_AGENT = "TeslaLink/0.1 (signed commands; +https://teslalink.vercel.app)";
/** Hosts a 421 may send us to. Go accepts any valid domain; TeslaLink only follows Tesla's own,
 *  since the access token goes with the request. ".tesla.cn" is included because the China
 *  region's own Fleet API host (FLEET_API_BASE.cn) is there. */
const TESLA_HOST_SUFFIXES = [".tesla.com", ".teslamotors.com", ".tesla.cn"];
/** Go's pattern for the 421 body ("user out of region, use base URL: https://…"). */
const BASE_URL_IN_BODY = /use base URL: https:\/\/([-a-z0-9.]*)/;
/** Connection errors from undici that mean nothing was sent: the connection never opened. */
const NOT_CONNECTED = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH", "UND_ERR_CONNECT_TIMEOUT"]);

/** One POST's result before it is sorted. `body` is null when it couldn't be read whole. */
type Posted =
  | { kind: "http"; status: number; body: string | null; bodyProblem?: string }
  | { kind: "no_answer"; reachedTesla: boolean; detail: string };

export class FleetTransport implements Transport {
  private base: string;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;

  constructor(private readonly o: FleetTransportOptions) {
    this.base = FLEET_API_BASE[o.region];
    this.fetchFn = o.fetchFn ?? fetch;
    this.timeoutMs = o.timeoutMs ?? POST_TIMEOUT_MS;
  }

  /** The Fleet API server in use; a 421 can move it for the rest of this transport's life. */
  get baseUrl(): string {
    return this.base;
  }

  async send(routableMessage: Uint8Array, opts: { signal: AbortSignal }): Promise<TransportResult> {
    const { signal } = opts;
    if (signal.aborted) return { kind: "error", detail: "Ran out of time before anything was sent." };
    const body = JSON.stringify({ routable_message: Buffer.from(routableMessage).toString("base64") });

    let token: string;
    try {
      token = await this.o.tokens.validAccessToken();
    } catch (e) {
      return tokenFailure(e);
    }
    let refreshed = false;
    let moved = false;
    for (;;) {
      // Only reached again after a 401 or 421, which Tesla answered without passing anything on.
      if (signal.aborted) return { kind: "error", detail: "Ran out of time before the message could be sent again." };
      const r = await this.post(body, token, signal);
      if (r.kind === "no_answer") return r.reachedTesla ? { kind: "maybe", detail: r.detail } : { kind: "retry", detail: r.detail };

      const { status } = r;
      const text = r.body ?? "";
      if (status === 200) return r.body == null ? { kind: "maybe", detail: r.bodyProblem ?? "Tesla's answer couldn't be read" } : replyFrom(r.body);
      if (status === 401) {
        // The token was refused: refresh once and send the same bytes again.
        if (refreshed) return { kind: "error", detail: "Tesla didn't accept this account's sign-in. Sign in again: Settings › Tesla accounts." };
        refreshed = true;
        try {
          token = await this.o.tokens.forceRefresh();
        } catch (e) {
          return tokenFailure(e);
        }
        continue;
      }
      if (status === 421) {
        // "User out of region": Tesla names the right server. Follow it once, and only to Tesla.
        const host = moved ? null : teslaHostIn(text);
        if (!host) return { kind: "error", detail: "Tesla says this account belongs to another region's server, and TeslaLink couldn't follow it (421)." };
        moved = true;
        this.base = `https://${host}`;
        continue;
      }
      if (status === 403) return { kind: "forbidden", detail: `Tesla refused it (403)${snippet(text)}` };
      // A 408 that isn't "vehicle is offline" means Tesla's server gave up waiting for the car's
      // answer: the message may already have reached the car (Go calls it temporary and resends,
      // which would repeat a honk or trunk MOVE), so only a handshake may be sent again.
      if (status === 408) return /vehicle is offline/i.test(text) ? { kind: "asleep" } : { kind: "relay_timeout", detail: "Tesla's server timed out waiting for the car" };
      if (status === 422) return { kind: "not_supported" };
      if (status === 429) return { kind: "rate_limited" };
      if (status === 503) return { kind: "asleep" };
      // Go: anything that isn't 4xx (or 503) may have succeeded, so it's never sent again.
      if (status >= 500 || (status >= 200 && status < 300)) return { kind: "maybe", detail: `Tesla's server answered ${status}` };
      if (status >= 300 && status < 400) return { kind: "error", detail: `Tesla's server answered with a redirect (${status})` };
      return { kind: "error", detail: `Tesla answered ${status}${snippet(text)}` };
    }
  }

  /** One POST with the per-request timeout, its body read up to MAX_RESPONSE_BYTES. */
  private async post(body: string, token: string, signal: AbortSignal): Promise<Posted> {
    const url = `${this.base}/api/1/vehicles/${encodeURIComponent(this.o.vin)}/signed_command`;
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const both = AbortSignal.any([signal, timeout]);
    let res: Response;
    try {
      res = await this.fetchFn(url, {
        method: "POST",
        headers: { "user-agent": USER_AGENT, "content-type": "application/json", authorization: `Bearer ${token}`, accept: "*/*" },
        body,
        signal: both,
        // A followed 307/308 would send the signed message a second time, somewhere else.
        redirect: "manual",
      });
    } catch (e) {
      this.o.onRequest?.(0);
      if (both.aborted) {
        return { kind: "no_answer", reachedTesla: true, detail: timeout.aborted ? `Tesla's server didn't answer within ${Math.round(this.timeoutMs / 1000)} s` : "Ran out of time waiting for Tesla's server" };
      }
      // A connection that never opened sent nothing; one that broke afterwards may have delivered
      // the message (spec §10.11), so only the first is safe to send again.
      return notConnected(e)
        ? { kind: "no_answer", reachedTesla: false, detail: "Couldn't reach Tesla's server" }
        : { kind: "no_answer", reachedTesla: true, detail: "The connection to Tesla's server broke before it answered" };
    }
    this.o.onRequest?.(res.status);
    const read = await readCapped(res, MAX_RESPONSE_BYTES);
    return typeof read === "string" ? { kind: "http", status: res.status, body: read } : { kind: "http", status: res.status, body: null, bodyProblem: read.problem };
  }
}

/** The car's answer from a 200: {"response": "<base64 RoutableMessage>"}. Anything else may still
 *  mean the car ran the command (Go: CommandError{PossibleSuccess: true}). */
function replyFrom(body: string): TransportResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return { kind: "maybe", detail: "Tesla's answer wasn't JSON" };
  }
  const response = (parsed as { response?: unknown } | null)?.response;
  // Go's encoding/json writes []byte as standard base64 with padding.
  if (typeof response !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(response) || response.length % 4 === 1) {
    return { kind: "maybe", detail: "Tesla's answer didn't include the car's reply" };
  }
  return { kind: "reply", bytes: Buffer.from(response, "base64") };
}

/** Reads a body as text, stopping past `max` bytes. */
async function readCapped(res: Response, max: number): Promise<string | { problem: string }> {
  const tooLarge = { problem: `Tesla's answer was longer than ${max} bytes` };
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) {
    await res.body?.cancel().catch(() => undefined);
    return tooLarge;
  }
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > max) {
        await reader.cancel().catch(() => undefined);
        return tooLarge;
      }
      chunks.push(value);
    }
  } catch {
    return { problem: "Tesla's answer was cut off" };
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** True when fetch failed before a connection existed (undici's TypeError("fetch failed") has the
 *  system error in `cause`). */
function notConnected(e: unknown): boolean {
  const cause = (e as { cause?: { code?: unknown } } | null)?.cause;
  return typeof cause?.code === "string" && NOT_CONNECTED.has(cause.code);
}

/** The host a 421 names, if it's one of Tesla's. Only the captured host name is used (the URL is
 *  rebuilt as https://<host>), so nothing like "tesla.com@elsewhere" can get through. */
function teslaHostIn(body: string): string | null {
  const host = BASE_URL_IN_BODY.exec(body)?.[1];
  if (!host || host.length > 253 || host.startsWith(".") || host.startsWith("-") || host.endsWith(".") || host.includes("..")) return null;
  return TESLA_HOST_SUFFIXES.some((s) => host.endsWith(s)) ? host : null;
}

/** A short, single-line piece of Tesla's error body for a result's detail. */
function snippet(text: string): string {
  let message = text;
  try {
    const j = JSON.parse(text) as { error?: unknown; error_description?: unknown };
    message = [j.error, j.error_description].filter((x) => typeof x === "string" && x).join(": ");
  } catch {
    /* not JSON: use the text */
  }
  const clean = message.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 200);
  return clean ? `: ${clean}` : "";
}

function tokenFailure(e: unknown): TransportResult {
  const expired = (e as { code?: unknown } | null)?.code === "token_expired";
  return { kind: "error", detail: expired ? "This Tesla account needs signing in again: Settings › Tesla accounts." : "Couldn't get a Tesla access token for this account." };
}
