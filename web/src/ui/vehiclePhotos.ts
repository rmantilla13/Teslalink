// The images of the car on the Car screen, best first:
//  1. Tesla's configurator render of the car in its own paint and wheels (the "builder image"),
//     for the designs the configurator can still draw (builderImageURL below).
//  2. A photo of its model and generation, openly licensed from Wikimedia Commons. The
//     backgrounds were removed locally (macOS Vision's subject lifting), every car faces left,
//     and each is 1000 px wide WebP in public/vehicles. This table is the one record of where each
//     photo came from: Settings › Photo credits renders it, and public/vehicles/CREDITS.md must
//     match it (a test checks).
//  3. The drawn render (CarRender), for anything else and whenever an image fails to load.

import { modelFromVIN, modelYearFromVIN } from "../core/fleet/models";
import type { VehicleConfig } from "../core/models";
import { paintCode, wheelCode } from "../core/vehicleImage";

export interface VehiclePhoto {
  /** File name in public/vehicles, without the extension. */
  key: string;
  label: string;
  width: number;
  height: number;
  /** The original's file name on Wikimedia Commons. */
  title: string;
  author: string;
  source: string;
  license: "CC0" | "CC BY-SA 4.0";
  licenseUrl: string;
  /** What was changed from the original (CC BY-SA asks for this; recorded for all). */
  changes: string;
}

const CC0 = { license: "CC0", licenseUrl: "https://creativecommons.org/publicdomain/zero/1.0/" } as const;
const commons = (title: string) => `https://commons.wikimedia.org/wiki/File:${encodeURI(title.replace(/ /g, "_"))}`;
const CUT = "Background removed, scaled to 1000 px wide, saved as WebP.";

function photo(p: Omit<VehiclePhoto, "source">): VehiclePhoto {
  return { ...p, source: commons(p.title) };
}

export const VEHICLE_PHOTOS = {
  models: photo({ key: "model-s", label: "Model S", width: 1000, height: 473, title: "22 Tesla Model S Plaid.jpg", author: "HJUdall", ...CC0, changes: CUT }),
  model3: photo({ key: "model-3", label: "Model 3 (2024 on)", width: 1000, height: 505, title: "24 Tesla Model 3 Long Range.jpg", author: "HJUdall", ...CC0, changes: CUT }),
  model3Legacy: photo({ key: "model-3-2017", label: "Model 3 (2017–2023)", width: 1000, height: 506, title: "22 Tesla Model 3 Long Range.jpg", author: "HJUdall", ...CC0, changes: CUT }),
  modelx: photo({
    key: "model-x", label: "Model X", width: 1000, height: 496, title: "Tesla Model X Plaid Shadow Grey 01.jpg", author: "Ethan Llamas",
    license: "CC BY-SA 4.0", licenseUrl: "https://creativecommons.org/licenses/by-sa/4.0/",
    changes: "Background removed, mirrored to face left, scaled to 1000 px wide, saved as WebP. This adaptation is also licensed CC BY-SA 4.0.",
  }),
  modely: photo({ key: "model-y", label: "Model Y (2025 on)", width: 1000, height: 559, title: "26 Tesla Model Y Long Range.jpg", author: "HJUdall", ...CC0, changes: CUT }),
  modelyLegacy: photo({ key: "model-y-2020", label: "Model Y (2020–2024)", width: 1000, height: 567, title: "23 Tesla Model Y Long Range.jpg", author: "HJUdall", ...CC0, changes: CUT }),
  cybertruck: photo({
    key: "cybertruck", label: "Cybertruck", width: 1000, height: 431, title: "2024 Tesla Cybertruck, front left, 07-27-2024.jpg", author: "Cutlass",
    ...CC0, changes: "Background and ground shadow removed, scaled to 1000 px wide, saved as WebP.",
  }),
} satisfies Record<string, VehiclePhoto>;

export const photoURL = (p: VehiclePhoto) => `/vehicles/${p.key}.webp`;

// Wheel names tell the generations apart better than the model year, which overlaps by market
// (a Shanghai-built Model 3 of model year 2023 can already be the 2024 design). The older names
// come from the Fleet API's vehicle_config.wheel_type (as in the configurator table). Of the newer
// ones only Glider18 (a 2024 Model 3, 2026-11-30) has been seen in a real response; the rest
// (Photon, Nova, Warp, Aperture, Crossflow, Helix) are the wheels' public names, so the model year
// still decides when nothing matches.
const NEWER_WHEELS = { model3: /glider|photon|nova|warp/i, modely: /aperture|crossflow|helix/i };
const OLDER_WHEELS = { model3: /pinwheel|aero|stiletto|sport|uberturbine/i, modely: /gemini|apollo|induction|uberturbine/i };
// First model year of the current design. Model Y's 2025 also covers some late older-design
// cars, but most 2025 cars are the new design.
const NEWER_FROM = { model3: 2024, modely: 2025 };

function newerDesign(line: "model3" | "modely", wheel: string | null | undefined, vin: string): boolean {
  if (wheel && NEWER_WHEELS[line].test(wheel)) return true;
  if (wheel && OLDER_WHEELS[line].test(wheel)) return false;
  const year = modelYearFromVIN(vin);
  return year == null || year >= NEWER_FROM[line]; // no year (an unreadable VIN): show the current design
}

/** The photo for a car, or null when there's none for its model (the drawn render is used then). */
export function photoFor(config: VehicleConfig | null | undefined, vin: string): VehiclePhoto | null {
  const model = config && config.model !== "unknown" ? config.model : modelFromVIN(vin);
  switch (model) {
    case "models": return VEHICLE_PHOTOS.models;
    case "modelx": return VEHICLE_PHOTOS.modelx;
    case "cybertruck": return VEHICLE_PHOTOS.cybertruck;
    case "model3": return newerDesign("model3", config?.wheelType, vin) ? VEHICLE_PHOTOS.model3 : VEHICLE_PHOTOS.model3Legacy;
    case "modely": return newerDesign("modely", config?.wheelType, vin) ? VEHICLE_PHOTOS.modely : VEHICLE_PHOTOS.modelyLegacy;
    default: return null;
  }
}

// MARK: Builder images

export interface BuilderImage {
  url: string;
  /** Where the car sits in the 720 × 405 render (fractions of its width and height), so the stage
   *  can crop the empty margins. */
  crop: { x: number; y: number; w: number; h: number };
}

const COMPOSITOR = "https://static-assets.tesla.com/configurator/compositor";
const MODEL_CODE = { model3: "m3", modely: "my" } as const;

/** The older designs: the wheels the configurator draws, base wheel first. It draws a wheel it
 *  doesn't know as no wheel at all, so anything else gets the base wheel. */
const LEGACY_WHEELS = { model3: ["W38B", "W39B", "W32P"], modely: ["WY19B", "WY20P", "WY21P"] };
const LEGACY_CROP = { x: 0.05, y: 0.22, w: 0.89, h: 0.57 };

/** The current designs, as tesla.com's design studio asks for them (2026-11-30): a trim and an
 *  interior are required, so these use the standard trim's body and the black interior (barely
 *  visible from outside). Only the standard 18-inch wheels' codes are known; other wheels get them. */
const CURRENT = {
  // The Fleet API calls the 2024 Model 3's 18-inch wheel "Glider18" (seen 2026-11-30); tesla.com calls it Photon.
  model3: { trim: "MT367", interior: "IBB8", view: "STUD_FRONT34", wheels: [[/glider|photon/i, "W38C"]] as [RegExp, string][] },
  modely: { trim: "MTY97", interior: "IBB6", view: "FRONT34", wheels: [[/aperture/i, "WY18P"]] as [RegExp, string][] },
};
const CURRENT_CROP = { x: 0.21, y: 0.24, w: 0.59, h: 0.48 };

const compositorURL = (model: "model3" | "modely", options: string[], view: string) =>
  `${COMPOSITOR}?${new URLSearchParams({
    context: "design_studio_2", options: options.map((o) => "$" + o).join(","), view, model: MODEL_CODE[model], size: "800", bkba_opt: "1",
  }).toString()}`;

/** Tesla's configurator render of the car in its own paint (the "builder image"), three-quarter
 *  view, 720 × 405 with a transparent background, for every Model 3 and Model Y; null for other
 *  models, and while the car's reported colour (vehicle_config.exterior_color) is missing or
 *  unknown: a newly linked car reports it with its first full reading, and until then Tesla would
 *  draw a paint that isn't the car's. Paint and wheels come only from what the car reports, never
 *  from the vehicle list's option codes, which for a Model 3 or Y are often the same placeholder
 *  for every car (Solid Black, 19-inch wheels).
 *  Checked 2026-11-30: the older designs render in their own wheels too; the current ones in the
 *  standard 18-inch wheels unless TeslaLink knows the code. The configurator draws the Model S as
 *  the 2012 car and the Model X without wheels, and has no Cybertruck, so those keep their photo. */
export function builderImage(config: VehicleConfig | null | undefined, vin: string): BuilderImage | null {
  const model = config && config.model !== "unknown" ? config.model : modelFromVIN(vin);
  if (model !== "model3" && model !== "modely") return null;
  const paint = paintCode(config?.exteriorColor);
  if (!paint) return null;
  const wheelName = config?.wheelType ?? "";
  if (newerDesign(model, wheelName, vin)) {
    const c = CURRENT[model];
    const wheel = c.wheels.find(([name]) => name.test(wheelName))?.[1] ?? c.wheels[0][1];
    return { url: compositorURL(model, [c.trim, paint, wheel, c.interior], c.view), crop: CURRENT_CROP };
  }
  const known = wheelCode(wheelName);
  const wheel = known && LEGACY_WHEELS[model].includes(known) ? known : LEGACY_WHEELS[model][0];
  return { url: compositorURL(model, [paint, wheel], "STUD_3QTR"), crop: LEGACY_CROP };
}
