import { defineConfig } from "vite-plus";

export default defineConfig({
  define: {
    RIME_WEB_ORIGIN: JSON.stringify("https://rime.example"),
    RIME_KIT_ORIGIN: JSON.stringify("https://kit.example"),
    "import.meta.env.VITE_RIME_JOB_PROTOCOL": JSON.stringify("2"),
  },
  test: {
    expect: { requireAssertions: true },
    include: ["test/**/*.test.ts"],
    environment: "node",
  },
});
