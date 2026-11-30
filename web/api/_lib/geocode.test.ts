import { describe, expect, it } from "vitest";
import { Geocoder, placeIsStale, shortAddress } from "./geocode";

describe("reverse geocoding", () => {
  it("shortens Nominatim's answer to street and town", () => {
    // Nominatim's real answer for a point in Times Square (2026-11-30), trimmed.
    expect(shortAddress({ name: "7th Avenue", category: "highway", address: {
      road: "7th Avenue", commercial: "Times Square", suburb: "Manhattan", county: "New York County", city: "New York", state: "New York", postcode: "10036",
    } })).toBe("7th Avenue, New York");
    expect(shortAddress({ address: { house_number: "12", road: "Main St", town: "Wesley Chapel" } })).toBe("12 Main St, Wesley Chapel");
    expect(shortAddress({ name: "Supercharger", address: { amenity: "Supercharger", village: "Lutz" } })).toBe("Supercharger, Lutz");
    expect(shortAddress({ display_name: "Somewhere, Some County, Florida, United States" })).toBe("Somewhere, Some County");
    expect(shortAddress({ error: "Unable to geocode" })).toBeNull();
  });

  it("looks the car up again only when it has moved", () => {
    const prev = { lat: 28.18, lon: -82.35, address: "Home", at: 0 };
    expect(placeIsStale(null, 28.18, -82.35, false, 1)).toBe(true);
    expect(placeIsStale(prev, 28.1801, -82.3501, false, 10_000_000)).toBe(false); // ~15 m: parked in the same spot
    expect(placeIsStale(prev, 28.19, -82.35, false, 1)).toBe(true); // ~1.1 km away, parked
    expect(placeIsStale(prev, 28.19, -82.35, true, 60_000)).toBe(false); // driving: at most every 2 minutes
    expect(placeIsStale(prev, 28.19, -82.35, true, 120_000)).toBe(true);
  });

  it("identifies itself and sends only coordinates", async () => {
    let url = "", agent = "";
    const g = new Geocoder((async (u: string | URL | Request, init?: RequestInit) => {
      url = String(u); agent = new Headers(init?.headers).get("user-agent") ?? "";
      return new Response(JSON.stringify({ address: { road: "Main St", city: "Tampa" } }), { status: 200 });
    }) as typeof fetch);
    expect(await g.reverse(28.123456789, -82.987654321)).toBe("Main St, Tampa");
    expect(new URL(url).searchParams.get("lat")).toBe("28.12346");
    expect(agent).toMatch(/^TeslaLink\//);
    expect(await new Geocoder((async () => new Response("busy", { status: 429 })) as typeof fetch).reverse(1, 2)).toBeNull();
  });
});
