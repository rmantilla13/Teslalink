// The car images: Tesla configurator renders for every Model 3 and Model Y, the photo picker
// (model line, then generation by wheels and model year), and the photo files' agreement with
// their credits.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { modelYearFromVIN } from "../core/fleet/models";
import type { VehicleConfig, VehicleModel } from "../core/models";
import { builderImage, photoFor, VEHICLE_PHOTOS } from "./vehiclePhotos";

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

describe("builderImage", () => {
  const param = (img: { url: string } | null, key: string) => (img ? new URL(img.url).searchParams.get(key) : null);
  const options = (img: { url: string } | null) => param(img, "options");
  const paint = (exteriorColor: string, model: VehicleModel, wheelType?: string): VehicleConfig => ({ model, exteriorColor, wheelType, optionCodes: [] });

  it("renders the older Model 3 and Model Y in their paint and wheels", () => {
    const m3 = builderImage(paint("DeepBlue", "model3", "Stiletto19"), "5YJ3E1EA7KF000001"); // 2019
    expect(m3?.url).toBe("https://static-assets.tesla.com/configurator/compositor?context=design_studio_2&options=%24PPSB%2C%24W39B&view=STUD_3QTR&model=m3&size=800&bkba_opt=1");
    expect(options(builderImage(paint("RedMulticoat", "modely", "Induction20"), "5YJYGDEE5MF000001"))).toBe("$PPMR,$WY20P"); // 2021
  });

  it("gives an older car's unknown wheel the base wheel, since Tesla would draw none", () => {
    expect(options(builderImage(paint("PearlWhite", "model3", "PinwheelRefresh18"), "5YJ3E1EA7KF000001"))).toBe("$PPSW,$W38B");
    expect(options(builderImage(paint("PearlWhite", "modely"), "5YJYGDEE5MF000001"))).toBe("$PPSW,$WY19B");
    // The vehicle list's option codes don't choose the wheels: they're often a placeholder.
    expect(options(builderImage({ ...paint("PearlWhite", "model3"), optionCodes: ["W39B"] }, "5YJ3E1EA7KF000001"))).toBe("$PPSW,$W38B");
  });

  it("renders the current designs as tesla.com's design studio asks for them", () => {
    const m3 = builderImage(paint("PearlWhite", "model3"), "LRW3E7FS2RC000001"); // 2024
    expect(options(m3)).toBe("$MT367,$PPSW,$W38C,$IBB8");
    expect(param(m3, "view")).toBe("STUD_FRONT34");
    const my = builderImage(paint("DiamondBlack", "modely", "Aperture18"), "7SAYGDEE5SF000001"); // 2025
    expect(options(my)).toBe("$MTY97,$PX02,$WY18P,$IBB6");
    expect(param(my, "view")).toBe("FRONT34");
    // The wheel name can say it's the current design when the model year can't.
    expect(options(builderImage(paint("StealthGrey", "model3", "Photon18"), "5YJ3E1EA7KF000001"))).toBe("$MT367,$PN01,$W38C,$IBB8");
    // The Fleet API's name for the 2024 Model 3's 18-inch wheel, seen on a real car.
    expect(options(builderImage(paint("UltraRed", "model3", "Glider18"), "5YJ3E1EA7KF000001"))).toBe("$MT367,$PR01,$W38C,$IBB8");
    // Wheels it doesn't know a code for get the standard ones.
    expect(options(builderImage(paint("UltraRed", "modely", "Helix20"), "7SAYGDEE5SF000001"))).toBe("$MTY97,$PR01,$WY18P,$IBB6");
  });

  it("crops each design to where its renders put the car", () => {
    expect(builderImage(paint("PearlWhite", "model3", "Aero18"), "5YJ3E1EA7KF000001")?.crop).toEqual({ x: 0.05, y: 0.22, w: 0.89, h: 0.57 });
    expect(builderImage(paint("PearlWhite", "model3"), "LRW3E7FS2RC000001")?.crop).toEqual({ x: 0.21, y: 0.24, w: 0.59, h: 0.48 });
  });

  it("leaves models Tesla can't draw to the photo", () => {
    expect(builderImage(paint("PearlWhite", "models"), "5YJSA1E2XNF000001")).toBeNull(); // drawn as the 2012 car
    expect(builderImage(paint("PearlWhite", "modelx"), "5YJXCAE2XLF000001")).toBeNull(); // drawn without wheels
    expect(builderImage(paint("PearlWhite", "cybertruck"), "7G2CEHED5RA000001")).toBeNull();
    expect(builderImage(paint("PearlWhite", "unknown"), NO_YEAR)).toBeNull();
  });

  it("reads the model from the VIN when the config doesn't say", () => {
    expect(param(builderImage(paint("PearlWhite", "unknown"), "5YJ3E1EA7KF000001"), "model")).toBe("m3");
  });

  it("waits for the car's reported paint rather than draw one that isn't the car's", () => {
    // A newly linked car: the vehicles row has the model and option codes, the paint comes later.
    expect(builderImage({ model: "model3", optionCodes: [] }, "5YJ3E1EA7KF000001")).toBeNull();
    // The vehicle list's placeholder option codes (Solid Black, 19-inch wheels) aren't the car's paint.
    const placeholder = "AD15,MDL3,PBSB,RENA,BT37,ID3W,RF3G,S3PB,DRLH,DV2W,W39B,APF0,COUS,BC3B,CH07,PC30,FC3P,FG31,GLFR,HL31,HM31,IL31,LTPB,MR31,FM3B,RS3H,SA3P,STCP,SC04,SU3C,T3CA,TW00,TM00,UT3P,WR00,AU3P,APH3,AF00,ZCST,MI00,CDM0".split(",");
    expect(builderImage({ model: "model3", optionCodes: placeholder }, "5YJ3E1EA7KF000001")).toBeNull();
    expect(builderImage({ model: "model3", exteriorColor: null, optionCodes: ["PMNG"] }, "5YJ3E1EA7JF000001")).toBeNull();
    expect(builderImage(paint("SomeNewPaint", "modely", "Gemini19"), "5YJYGDEE5MF000001")).toBeNull();
    expect(builderImage(null, "LRW3E7FS2RC000001")).toBeNull();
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
