// The photo picker (model line, then generation by wheels and model year) and the photo files'
// agreement with their credits.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { modelYearFromVIN } from "../core/fleet/models";
import type { VehicleConfig, VehicleModel } from "../core/models";
import { photoFor, VEHICLE_PHOTOS } from "./vehiclePhotos";

const cfg = (model: VehicleModel, wheelType?: string): VehicleConfig => ({ model, wheelType, optionCodes: [] });
/** A made-up VIN with no model letter (4th) or year code (10th) TeslaLink knows. */
const NO_YEAR = "AAAAAAAAA0A000001";

describe("modelYearFromVIN", () => {
  it("reads position 10 through the letter table", () => {
    expect(modelYearFromVIN("5YJ3E1EA7KF000001")).toBe(2019); // K
    expect(modelYearFromVIN("LRW3E7FS2RC000001")).toBe(2024); // R (character arithmetic would say 2027)
    expect(modelYearFromVIN("7SAYGDEE5TF000001")).toBe(2026); // T
    expect(modelYearFromVIN("5yjsa1e2xnf000001")).toBe(2022); // lower case
  });

  it("has no year for codes outside 2010–2030 or malformed VINs", () => {
    expect(modelYearFromVIN(NO_YEAR)).toBeNull(); // 0 is never a year code
    expect(modelYearFromVIN("5YJ3E1EA781000001")).toBeNull(); // 8: 2008 or 2038
    expect(modelYearFromVIN("5YJ3E1EA7")).toBeNull();
  });
});

describe("photoFor", () => {
  it("picks one photo per model line", () => {
    expect(photoFor(cfg("models"), "5YJSA1E2XNF000001")?.key).toBe("model-s");
    expect(photoFor(cfg("modelx"), "5YJXCAE2XLF000001")?.key).toBe("model-x");
    expect(photoFor(cfg("cybertruck"), "7G2CEHED5RA000001")?.key).toBe("cybertruck");
  });

  it("tells Model 3 and Model Y generations apart by wheels, then model year", () => {
    expect(photoFor(cfg("model3"), "5YJ3E1EA7KF000001")?.key).toBe("model-3-2017"); // 2019
    expect(photoFor(cfg("model3"), "5YJ3E1EA7RF000001")?.key).toBe("model-3"); // 2024
    expect(photoFor(cfg("model3", "Photon18"), "LRW3E7FS2PC000001")?.key).toBe("model-3"); // a 2023 build on the new wheels
    expect(photoFor(cfg("model3", "Pinwheel18"), "5YJ3E1EA7RF000001")?.key).toBe("model-3-2017"); // a 2024 on the old ones
    expect(photoFor(cfg("modely"), "5YJYGDEE5MF000001")?.key).toBe("model-y-2020"); // 2021
    expect(photoFor(cfg("modely"), "7SAYGDEE5SF000001")?.key).toBe("model-y"); // 2025
    expect(photoFor(cfg("modely", "Crossflow19"), "7SAYGDEE5RF000001")?.key).toBe("model-y");
    expect(photoFor(cfg("modely", "Gemini19"), NO_YEAR)?.key).toBe("model-y-2020"); // the wheels say which
    expect(photoFor(cfg("model3"), NO_YEAR)?.key).toBe("model-3"); // no year, no wheels: the current design
  });

  it("falls back to the VIN's model line, then to no photo", () => {
    expect(photoFor(null, "5YJXCAE2XLF000001")?.key).toBe("model-x");
    expect(photoFor(cfg("unknown"), "5YJSA1E2XNF000001")?.key).toBe("model-s");
    expect(photoFor(cfg("unknown"), NO_YEAR)).toBeNull();
  });
});

describe("photo files and credits", () => {
  const dir = new URL("../../public/vehicles/", import.meta.url);
  const credits = readFileSync(new URL("CREDITS.md", dir), "utf8");
  for (const p of Object.values(VEHICLE_PHOTOS)) {
    it(`${p.key} matches the table and is credited`, () => {
      const file = readFileSync(new URL(`${p.key}.webp`, dir));
      // Extended WebP (VP8X, used for alpha): canvas width − 1 and height − 1, 24-bit little-endian.
      expect(file.toString("ascii", 12, 16)).toBe("VP8X");
      expect(file.readUIntLE(24, 3) + 1).toBe(p.width);
      expect(file.readUIntLE(27, 3) + 1).toBe(p.height);
      for (const s of [`${p.key}.webp`, p.label, p.title, p.author, p.license]) expect(credits).toContain(s);
    });
  }
});
