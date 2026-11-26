import { defineConfig } from "vite-plus";

export default defineConfig({
  test: {
    expect: { requireAssertions: true },
    include: ["test/**/*.test.ts"],
    environment: "node",
  },
});
