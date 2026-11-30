// Photos of each Tesla model for the Car screen, all openly licensed from Wikimedia Commons. The
// backgrounds were removed locally (macOS Vision's subject lifting), every car faces left, and
// each is 1000 px wide WebP in public/vehicles. This table is the one record of where each photo
// came from: Settings › Photo credits renders it, and public/vehicles/CREDITS.md must match it
// (a test checks). Models or generations without a photo fall back to the drawn render.

import { modelFromVIN, modelYearFromVIN } from "../core/fleet/models";
import type { VehicleConfig } from "../core/models";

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
// come from the Fleet API's vehicle_config.wheel_type (as in the configurator table); the newer
// ones (Photon, Nova, Warp, Crossflow, Helix) are the wheels' public names and haven't been seen
// in a real response yet, so the model year still decides when nothing matches.
const NEWER_WHEELS = { model3: /photon|nova|warp/i, modely: /crossflow|helix/i };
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
