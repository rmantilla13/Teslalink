// Which Fleet API requests Tesla charges for (requestKind), and that FleetClient reports each
// request with its kind, so the cost meter prices the billed ones and only counts the free ones.

import { describe, expect, it } from "vitest";
import { FleetClient, requestKind, type RequestInfo } from "./client.js";

const VIN = "5YJ3E1EA0TEST0001";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("requestKind: Tesla's pricing by endpoint", () => {
  it("free: the endpoints Tesla lists without a pricing category", () => {
    for (const path of [
      "/api/1/vehicles", // the list
      `/api/1/vehicles/${VIN}`, // one car's connection state: the poller's sleep check
      "/api/1/vehicles/1234567890", // the same, by numeric id
      `/api/1/vehicles/${VIN}/vehicle_data_cached`,
      `/api/1/vehicles/${VIN}/release_notes`,
      "/api/1/vehicles/fleet_status",
      "/api/1/vehicles/fleet_telemetry_config",
      `/api/1/vehicles/${VIN}/fleet_telemetry_config`,
      `/api/1/vehicles/${VIN}/fleet_telemetry_config_jws`,
      "/api/1/products",
      "/api/1/users/me",
      "/api/1/users/orders",
      "/api/1/users/region",
    ]) expect(requestKind(path), path).toBe("free");
  });

  it("billed readings", () => {
    for (const path of [
      `/api/1/vehicles/${VIN}/vehicle_data`,
      `/api/1/vehicles/${VIN}/nearby_charging_sites`,
      `/api/1/vehicles/${VIN}/specs`,
    ]) expect(requestKind(path), path).toBe("data");
  });

  it("wakes and commands keep their own prices", () => {
    expect(requestKind(`/api/1/vehicles/${VIN}/wake_up`)).toBe("wake");
    expect(requestKind(`/api/1/vehicles/${VIN}/signed_command`)).toBe("command");
    expect(requestKind(`/api/1/vehicles/${VIN}/command/flash_lights`)).toBe("command");
    expect(requestKind(`/api/1/vehicles/${VIN}/command/honk_horn`)).toBe("command");
  });

  it("matches whole segments: vehicle_data_cached is free, vehicle_data isn't", () => {
    expect(requestKind(`/api/1/vehicles/${VIN}/vehicle_data_cached`)).toBe("free");
    expect(requestKind(`/api/1/vehicles/${VIN}/vehicle_data`)).toBe("data");
    expect(requestKind(`/api/1/vehicles/${VIN}/vehicle_data_extra`)).toBe("data");
    expect(requestKind(`/api/1/vehicles/${VIN}/release_notes_v2`)).toBe("data");
  });

  it("ignores the query string, a trailing slash and the host", () => {
    expect(requestKind(`/api/1/vehicles/${VIN}/vehicle_data?endpoints=charge_state;drive_state`)).toBe("data");
    expect(requestKind(`/api/1/vehicles/${VIN}?x=1`)).toBe("free");
    expect(requestKind(`/api/1/vehicles/${VIN}/`)).toBe("free");
    expect(requestKind("/api/1/vehicles/")).toBe("free");
    expect(requestKind(`https://fleet-api.prd.na.vn.cloud.tesla.com/api/1/vehicles/${VIN}`)).toBe("free");
    expect(requestKind(`https://fleet-api.prd.na.vn.cloud.tesla.com/api/1/vehicles/${VIN}/vehicle_data`)).toBe("data");
  });

  it("anything it doesn't know counts as a billed reading, so the meter errs high", () => {
    for (const path of [
      `/api/1/vehicles/${VIN}/some_new_endpoint`,
      `/api/1/vehicles/${VIN}/fleet_telemetry_errors`,
      "/api/1/dx/charging/history",
      "/api/1/energy_sites/1/live_status",
      "/api/2/vehicles",
      "/somewhere/else",
      "",
    ]) expect(requestKind(path), path).toBe("data");
  });
});

describe("FleetClient reports each request's kind", () => {
  it("status checks, release notes and key checks are free; vehicle_data and chargers are billed", async () => {
    const seen: RequestInfo[] = [];
    const client = new FleetClient({
      region: "na", tokens: { validAccessToken: async () => "t", forceRefresh: async () => "t" },
      fetch: async (input) => {
        const url = String(input);
        if (url.includes("vehicle_data")) return json({ error: "vehicle unavailable" }, 408);
        if (url.endsWith(`/api/1/vehicles/${VIN}`)) return json({ response: { vin: VIN, state: "asleep" } });
        return json({ response: [] });
      },
      onRequest: (i) => seen.push(i),
    });
    expect(await client.status(VIN)).toBe("asleep");
    await expect(client.vehicleData(VIN)).rejects.toMatchObject({ code: "vehicle_unavailable" });
    await client.vehicles();
    await client.releaseNotes(VIN);
    await client.fleetStatus([VIN]);
    await client.nearbyChargingSites(VIN);
    expect(seen.map((i) => [i.path.replace(VIN, "{vin}"), i.status, i.kind])).toEqual([
      ["/api/1/vehicles/{vin}", 200, "free"],
      ["/api/1/vehicles/{vin}/vehicle_data", 408, "data"], // an asleep answer below 500 is still billed
      ["/api/1/vehicles", 200, "free"],
      ["/api/1/vehicles/{vin}/release_notes", 200, "free"],
      ["/api/1/vehicles/fleet_status", 200, "free"],
      ["/api/1/vehicles/{vin}/nearby_charging_sites", 200, "data"],
    ]);
  });
});
