import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [react()],
  // MapLibre is one ~1 MB chunk, loaded only when a map is on screen.
  build: { chunkSizeWarningLimit: 1200 },
  // TeslaLink's own port: Vite's default 5173 is what Vault Arms and healthOS use, so running
  // them side by side would collide (and share a localhost origin's storage).
  server: { port: 5317, strictPort: true },
  preview: { port: 5318, strictPort: true },
  test: {
    environment: "node",
    include: ["src/**/*.test.ts", "api/**/*.test.ts"],
  },
});
