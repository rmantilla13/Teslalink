// The car on the Car screen: a photo of its model (see vehiclePhotos.ts) standing on a glow that
// turns green and pulses while charging, blue while the charge port is open. Models without a
// photo, and photos that fail to load, get the steel side-view render from the design (iPad and
// Car artboards): flat steel body, dark glasshouse, the light-bar tail lamp and a charge port light.

import { useId, useState } from "react";
import type { VehicleConfig } from "../core/models";
import { photoFor, photoURL } from "./vehiclePhotos";

export function VehicleVisual({ vin, config, name, charging, portOpen }: {
  vin: string; config?: VehicleConfig | null; name: string; charging?: boolean; portOpen?: boolean;
}) {
  const photo = photoFor(config, vin);
  const [failed, setFailed] = useState<string | null>(null);
  const glow = charging ? "var(--charge)" : portOpen ? "var(--ion)" : "var(--lightbar)";
  return (
    <div className={`car-visual${charging ? " is-charging" : ""}`} style={{ ["--glow" as string]: glow }}>
      <div className="car-visual__glow" aria-hidden="true" />
      {photo && failed !== photo.key ? (
        <img className="car-visual__photo" src={photoURL(photo)} width={photo.width} height={photo.height}
          alt={`${name}, ${photo.label}`} decoding="async" onError={() => setFailed(photo.key)} />
      ) : (
        <CarRender name={name} paint={config?.exteriorColor} charging={charging} portOpen={portOpen} />
      )}
    </div>
  );
}

/** Approximate paint colours, as in the iOS app's Color.paint. */
export function paintColor(name: string | null | undefined): [string, string] {
  switch (name?.toLowerCase().replace(/\s/g, "")) {
    case "solidblack": case "obsidianblack": case "diamondblack": return ["#2a2d31", "#0d0f11"];
    case "pearlwhite": return ["#f2f4f5", "#b9bfc4"];
    case "deepblue": case "deepbluemetallic": return ["#3a5a92", "#14244a"];
    case "midnightsilver": case "stealthgrey": return ["#5a6068", "#2b2f34"];
    case "redmulticoat": case "ultrared": return ["#c2262f", "#5e0c10"];
    case "midnightcherryred": return ["#6b1424", "#2c050c"];
    case "quicksilver": case "silvermetallic": return ["#d4d8db", "#878d92"];
    case "marineblue": return ["#2d5e93", "#122a48"];
    default: return ["#d4dade", "#7f8890"]; // brushed steel
  }
}

export function CarRender({ name, paint, charging, portOpen, width = 330 }: {
  name: string; paint?: string | null; charging?: boolean; portOpen?: boolean; width?: number;
}) {
  const id = useId().replace(/:/g, "");
  const [top, bottom] = paintColor(paint);
  const port = charging ? "var(--charge)" : portOpen ? "var(--ion)" : null;
  return (
    <svg width={width} height={(width * 110) / 300} viewBox="0 0 300 110" role="img" aria-label={`${name}, side view`} style={{ maxWidth: "100%", height: "auto" }}>
      <defs>
        <linearGradient id={`${id}-steel`} x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor={top} /><stop offset="1" stopColor={bottom} /></linearGradient>
      </defs>
      <polygon points="10,78 14,60 62,51 150,21 232,29 288,47 292,78" fill={`url(#${id}-steel)`} />
      {/* Glass and tyres stay dark in both themes; only the body takes the paint. */}
      <polygon points="92,51 150,30 222,35 252,51" fill="#121518" />
      <line x1="10" y1="66" x2="292" y2="66" stroke="#5b646c" />
      <rect x="258" y="48" width="32" height="2.5" fill="var(--lightbar)" />
      <circle cx="72" cy="80" r="19" fill="#1a1e22" stroke="#3a4148" strokeWidth="3" />
      <circle cx="232" cy="80" r="19" fill="#1a1e22" stroke="#3a4148" strokeWidth="3" />
      <circle cx="72" cy="80" r="7" fill="#3a4148" />
      <circle cx="232" cy="80" r="7" fill="#3a4148" />
      {port && (
        <g>
          <circle cx="14" cy="64" r="8" fill={port} opacity="0.25">
            {charging && <animate attributeName="opacity" values="0.25;0.08;0.25" dur="1.6s" repeatCount="indefinite" />}
          </circle>
          <circle cx="14" cy="64" r="3.5" fill={port} />
        </g>
      )}
    </svg>
  );
}
