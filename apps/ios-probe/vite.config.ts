import { defineConfig } from "vite-plus";

// The page. The Service Worker is built by vite.sw.config.ts (it has to be a single
// classic script at /sw.js, so it cannot be a second entry here).
export default defineConfig({
  build: { outDir: "dist", target: "es2022" },
  test: {
    expect: { requireAssertions: true },
    include: ["src/**/*.test.ts", "server/**/*.test.ts"],
    environment: "node",
  },
});
