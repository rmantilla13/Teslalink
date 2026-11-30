// Port of API/VehicleImage.swift: a URL for Tesla's public configurator compositor, to show the
// car's real paint and wheels. Option codes are often stale for Model 3/Y, so recognised paint and
// wheel names from vehicle_config win.

import type { VehicleConfig, VehicleModel } from "./models.js";

export type ImageView = "STUD_3QTR" | "STUD_SIDE" | "STUD_FRONT" | "STUD_REAR";

const PAINT: Record<string, string> = {
  solidblack: "PBSB", obsidianblack: "PMBL", pearlwhite: "PPSW", deepblue: "PPSB", midnightsilver: "PMNG", redmulticoat: "PPMR",
  silvermetallic: "PMSS", stealthgrey: "PN01", ultrared: "PR01", quicksilver: "PN00", midnightcherryred: "PR00", marineblue: "PB02",
  diamondblack: "PX02",
};

const WHEELS: [string, string][] = [
  ["pinwheel18", "W38B"], ["aero18", "W38B"], ["stiletto19", "W39B"], ["sportwheel19", "W39B"], ["stiletto20", "W32P"],
  ["photon18", "W18P"], ["nova19", "W19N"], ["gemini19", "WY19B"], ["apollo19", "WY19B"], ["induction20", "WY20P"],
  ["uberturbine21", "WY21P"], ["tempest19", "WT19"], ["arachnid21", "WT21"], ["cyberstream", "WX20"],
];

const COMPOSITOR: Record<VehicleModel, string> = { models: "ms", model3: "m3", modelx: "mx", modely: "my", cybertruck: "ct", unknown: "m3" };

export const paintCode = (name: string | null | undefined) => (name ? PAINT[name.toLowerCase().replace(/ /g, "")] ?? null : null);
export function wheelCode(name: string | null | undefined): string | null {
  if (!name) return null;
  const n = name.toLowerCase();
  return WHEELS.find(([k]) => n.startsWith(k))?.[1] ?? null;
}

export function vehicleImageURL(config: VehicleConfig, view: ImageView = "STUD_3QTR", size = 1200): string | null {
  if (config.model === "unknown") return null;
  const options = config.optionCodes.filter((o) => !o.startsWith("P") && !o.startsWith("W"));
  const p = paintCode(config.exteriorColor) ?? config.optionCodes.find((o) => o.length === 4 && o.startsWith("P"));
  if (p) options.push(p);
  const w = wheelCode(config.wheelType) ?? config.optionCodes.find((o) => o.startsWith("W"));
  if (w) options.push(w);
  const q = new URLSearchParams({
    context: "design_studio_2", options: options.map((o) => "$" + o).join(","), view, model: COMPOSITOR[config.model], size: String(size), bkba_opt: "1",
  });
  return `https://static-assets.tesla.com/configurator/compositor?${q.toString()}`;
}
