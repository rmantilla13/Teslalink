import { describe, expect, it } from "vitest";
import { chargeToRow, driveToRow, geofenceToRow } from "./rows";

describe("row converters", () => {
  it("never write the id, which Postgres refuses on identity columns", () => {
    // Before this, every update of a running drive or charge failed on the server.
    expect(driveToRow({ id: 2, vin: "V", startDate: 1, isInferred: false }, "u", 1)).not.toHaveProperty("id");
    expect(chargeToRow({ id: 3, vin: "V", startDate: 1, sampleCount: 0 }, "u", 1)).not.toHaveProperty("id");
    expect(geofenceToRow({ id: 4, name: "Home", latitude: 1, longitude: 2, radiusM: 50 }, "u")).not.toHaveProperty("id");
  });
});
