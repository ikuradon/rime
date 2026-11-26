import { defineConfig } from "vite-plus";

// Builds src/sw/sw.ts into dist/sw.js as one IIFE: iOS Safari is the least forgiving
// about module Service Workers, so the probe ships a classic script.
export default defineConfig({
  publicDir: false,
  build: {
    outDir: "dist",
    emptyOutDir: false,
    target: "es2022",
    lib: {
      entry: "src/sw/sw.ts",
      formats: ["iife"],
      name: "rimeProbeSw",
      fileName: () => "sw.js",
    },
  },
});
