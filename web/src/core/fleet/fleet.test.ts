// Ported from CoreTests.swift (crypto, Fleet decoding, compositor, account linking), plus the
// web-only guarantees: refresh saves before use, and error statuses map to typed codes.

import { describe, expect, it } from "vitest";
import { vehicleImageURL } from "../vehicleImage.js";
import { accountOwners, claimsFromJWT, claimsRegion, combinedClaims, matchAccountByVins, regionFromTeslaCode, suggestedRegion } from "./accounts.js";
import { AuthError, codeFromCallback, exchangeCode, FleetAuth, generatePKCE, MemoryTokenStore, pkceChallenge, sha256, type FleetAppConfig, type OAuthToken } from "./auth.js";
import { FleetClient, FleetError } from "./client.js";
import { modelFromVIN, snapshotFromVehicleData, type RawVehicleData } from "./models.js";

const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

/** An unsigned JWT with this payload (the claims parser never checks signatures). */
function jwt(payload: Record<string, unknown>): string {
  const b64 = (s: string) => btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return `${b64('{"alg":"none"}')}.${b64(JSON.stringify(payload))}.sig`;
}

describe("crypto", () => {
  it("hashes SHA-256", async () => {
    expect(hex(await sha256(new TextEncoder().encode("abc")))).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });
  it("matches RFC 7636's PKCE example", async () => {
    expect(await pkceChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  });
});

describe("Fleet decoding", () => {
  it("decodes vehicle_data and converts units", () => {
    const env = JSON.parse(`{"response":{"vin":"5YJ3E1EA7KF000001","state":"online","option_codes":"AD15,MDL3,PBSB",
      "charge_state":{"battery_level":80,"usable_battery_level":79,"battery_range":250.0,"charging_state":"Charging",
        "charge_energy_added":12.5,"charger_power":11,"charger_voltage":240,"charger_actual_current":48,"charger_phases":1,
        "timestamp":1700000000000},
      "drive_state":{"shift_state":null,"speed":null,"power":0,"latitude":37.0,"longitude":-122.0,"heading":90,"timestamp":1700000001000},
      "vehicle_state":{"odometer":10000.0,"locked":true,"sentry_mode":false,"df":0,"pf":0,"dr":0,"pr":0,"ft":0,"rt":1,
        "tpms_pressure_fl":2.9,"car_version":"2026.32.1 abc","software_update":{"status":"","download_perc":0}},
      "vehicle_config":{"car_type":"model3","trim_badging":"74d","exterior_color":"DeepBlue","wheel_type":"Pinwheel18"}}}`) as { response: RawVehicleData };
    const s = snapshotFromVehicleData(env.response, Date.now());
    expect(s.ratedRangeKm!).toBeCloseTo(402.336, 3);
    expect(s.odometerKm!).toBeCloseTo(16093.44, 2);
    expect(s.chargingState).toBe("Charging");
    expect(s.shiftState).toBeNull();
    expect(s.speedKmh).toBeNull(); // no gear and no speed: unknown, not standing still
    expect(s.doorsOpen.rearTrunk).toBe(true);
    expect(s.softwareUpdateStatus).toBeNull();
    expect(s.config?.model).toBe("model3");
    expect(s.config?.optionCodes).toEqual(["AD15", "MDL3", "PBSB"]);
    expect(s.timestamp).toBe(1_700_000_001_000);
  });

  it("drops an unplugged car's charger noise and Tesla's \"<invalid>\" placeholder", () => {
    // As a real 2022 Model Y reported it, parked and unplugged.
    const s = snapshotFromVehicleData({ vin: "7SAYGDEF0NF000001", state: "online",
      charge_state: { charging_state: "Disconnected", charger_voltage: 2, charger_actual_current: 0, charger_power: 0, fast_charger_type: "<invalid>" },
    } as unknown as RawVehicleData, Date.now());
    expect(s.chargerVoltage).toBeNull();
    expect(s.chargerActualCurrent).toBeNull();
    expect(s.chargerPowerKw).toBe(0);
    expect(s.fastChargerType).toBeNull();
    const charging = snapshotFromVehicleData({ vin: "7SAYGDEF0NF000001", state: "online",
      charge_state: { charging_state: "Charging", charger_voltage: 400, charger_actual_current: 300, fast_charger_type: "Tesla" },
    } as unknown as RawVehicleData, Date.now());
    expect([charging.chargerVoltage, charging.chargerActualCurrent, charging.fastChargerType]).toEqual([400, 300, "Tesla"]);
  });

  it("reads the model from the VIN", () => {
    expect(modelFromVIN("7SAYGDEE0PA000001")).toBe("modely");
    expect(modelFromVIN("5YJSA1E2XLF000001")).toBe("models");
  });
});

describe("vehicle image", () => {
  it("uses the paint and wheels", () => {
    const url = vehicleImageURL({ model: "model3", exteriorColor: "DeepBlue", wheelType: "Stiletto19", optionCodes: ["MT337", "PBSB"] })!;
    expect(new URL(url).searchParams.get("options")).toBe("$MT337,$PPSB,$W39B");
    expect(url).toContain("model=m3");
  });
});

describe("account linking", () => {
  it("reads subject, region and email", () => {
    const c = claimsFromJWT(jwt({ sub: "user-1", ou_code: "EU", email: "a@b.c", aud: ["x"] }));
    expect(c?.subject).toBe("user-1");
    expect(claimsRegion(c)).toBe("eu");
    expect(c?.email).toBe("a@b.c");
  });

  it("reads the scopes the account granted", () => {
    expect(claimsFromJWT(jwt({ sub: "u", scp: ["openid", "vehicle_device_data", "vehicle_cmds"] }))?.scopes).toContain("vehicle_cmds");
    expect(claimsFromJWT(jwt({ sub: "u", scp: "openid vehicle_location" }))?.scopes).toEqual(["openid", "vehicle_location"]);
    expect(claimsFromJWT(jwt({ sub: "u" }))?.scopes).toBeNull();
  });

  it("treats every claim as optional", () => {
    expect(claimsFromJWT("opaque-refresh-token")).toBeNull();
    expect(claimsFromJWT("a.not-base64-json.c")).toBeNull();
    const bare = claimsFromJWT(jwt({ iat: 1 }));
    expect(bare).not.toBeNull();
    expect(bare?.subject).toBeNull();
    expect(claimsRegion(bare)).toBeNull();
    expect(claimsRegion(claimsFromJWT(jwt({ ou_code: "MARS" })))).toBeNull();
  });

  it("fills gaps from the ID token", () => {
    const c = combinedClaims(jwt({ sub: "u", ou_code: "NA" }), jwt({ sub: "other", email: "e@x.y" }));
    expect(c?.subject).toBe("u");
    expect(c?.email).toBe("e@x.y");
    expect(claimsRegion(c)).toBe("na");
    expect(combinedClaims("opaque", null)).toBeNull();
  });

  it("suggests a region from the country", () => {
    expect(suggestedRegion("DE", "150", "155")).toBe("eu");
    expect(suggestedRegion("ZA", "002", "018")).toBe("eu");
    expect(suggestedRegion("AE", "142", "145")).toBe("eu");
    expect(suggestedRegion("CN", "142", "030")).toBe("cn");
    expect(suggestedRegion("US", "019", "021")).toBe("na");
    expect(suggestedRegion("JP", "142", "030")).toBe("na");
    expect(suggestedRegion("AU", "009", "053")).toBe("na");
    expect(suggestedRegion(null, null, null)).toBe("na");
    expect(regionFromTeslaCode(" eu ")).toBe("eu");
  });

  it("polls a shared car once, from the first account", () => {
    expect(Object.fromEntries(accountOwners([{ id: "a", vins: ["V1", "V2"] }, { id: "b", vins: ["V2", "V3"] }]))).toEqual({ V1: "a", V2: "a", V3: "b" });
    const accounts = [{ id: "a", vins: ["V1", "V2"] }, { id: "b", vins: ["V3"] }];
    expect(matchAccountByVins(["V2", "V1"], accounts)).toBe("a");
    expect(matchAccountByVins(["V1"], accounts)).toBeNull();
    expect(matchAccountByVins([], accounts)).toBeNull();
  });

  it("signs in and returns the token with its claims", async () => {
    const pkce = await generatePKCE();
    const code = codeFromCallback(`https://teslalink.example/api/tesla/callback?code=c&state=${pkce.state}`, pkce.state);
    let sent: URLSearchParams | null = null;
    const canned: typeof fetch = async (_url, init) => {
      sent = new URLSearchParams(String(init?.body));
      return json({ access_token: jwt({ sub: "user-9", ou_code: "CN" }), refresh_token: "r1", id_token: jwt({ email: "x@y.z" }), expires_in: 3600 });
    };
    const config: FleetAppConfig = { clientID: "id", clientSecret: "s", redirectURI: "https://teslalink.example/api/tesla/callback", region: "cn" };
    const r = await exchangeCode({ config, code, verifier: pkce.verifier, fetch: canned });
    expect(r.token.refreshToken).toBe("r1");
    expect(r.claims?.subject).toBe("user-9");
    expect(claimsRegion(r.claims)).toBe("cn");
    expect(r.claims?.email).toBe("x@y.z");
    expect(sent!.get("client_secret")).toBe("s");
    expect(sent!.get("audience")).toBe("https://fleet-api.prd.cn.vn.cloud.tesla.cn");
    expect(() => codeFromCallback("https://x/cb?code=c&state=other", pkce.state)).toThrow(AuthError);
  });
});

describe("tokens in use", () => {
  const config: FleetAppConfig = { clientID: "id", redirectURI: "https://x/cb", region: "na" };
  const expired: OAuthToken = { accessToken: "old", refreshToken: "r0", expiresAt: 0 };

  it("saves a refreshed token before handing it out, once for concurrent callers", async () => {
    const events: string[] = [];
    let calls = 0;
    const store = new MemoryTokenStore(expired);
    const save = store.save.bind(store);
    store.save = async (t) => { await new Promise((r) => setTimeout(r, 5)); events.push(`saved ${t?.accessToken}`); await save(t); };
    const canned: typeof fetch = async () => { calls++; return json({ access_token: "new", refresh_token: "r1", expires_in: 3600 }); };
    const auth = new FleetAuth(config, store, canned);
    const [a, b] = await Promise.all([auth.validAccessToken().then((t) => { events.push(`used ${t}`); return t; }), auth.validAccessToken()]);
    expect(a).toBe("new");
    expect(b).toBe("new");
    expect(calls).toBe(1); // single-use refresh tokens: refresh once
    expect(events[0]).toBe("saved new"); // saved before anyone used it
    expect((await store.load())?.refreshToken).toBe("r1");
  });

  it("forgets a refresh token Tesla rejects", async () => {
    const store = new MemoryTokenStore(expired);
    const auth = new FleetAuth(config, store, async () => json({ error: "invalid_grant" }, 400));
    await expect(auth.validAccessToken()).rejects.toMatchObject({ code: "token_expired" });
    expect(await store.load()).toBeNull();
  });

  it("maps statuses to typed errors and counts every request", async () => {
    const statuses = [408, 412, 421, 429, 500];
    const seen: number[] = [];
    for (const status of statuses) {
      const client = new FleetClient({
        region: "na", tokens: { validAccessToken: async () => "t", forceRefresh: async () => "t" },
        fetch: async () => json({ error: "x" }, status, status === 429 ? { "retry-after": "17" } : {}),
        onRequest: (i) => seen.push(i.status),
      });
      const err = await client.vehicleData("VIN").then(() => null, (e: FleetError) => e);
      expect(err).toBeInstanceOf(FleetError);
      expect(err!.code).toBe({ 408: "vehicle_unavailable", 412: "not_registered_in_region", 421: "wrong_region", 429: "rate_limited", 500: "http" }[status]);
      if (status === 429) expect(err!.retryAfterS).toBe(17);
    }
    expect(seen).toEqual(statuses);
  });

  it("retries once with a fresh token after a 401", async () => {
    let refreshed = 0;
    const answers = [json({}, 401), json({ response: { vin: "V", state: "asleep" } })];
    const client = new FleetClient({
      region: "eu", tokens: { validAccessToken: async () => "t", forceRefresh: async () => { refreshed++; return "t2"; } },
      fetch: async () => answers.shift()!,
    });
    expect(await client.status("V")).toBe("asleep");
    expect(refreshed).toBe(1);
  });
});
