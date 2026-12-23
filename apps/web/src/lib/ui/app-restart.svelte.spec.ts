import { afterEach, expect, test, vi } from "vite-plus/test";
import { ApiFailure } from "../api/error.ts";
import type { Boot } from "./account-flow.ts";

const boot = vi.hoisted(() => vi.fn<() => Promise<Boot>>());
const transport = vi.hoisted(() => vi.fn<typeof fetch>());
vi.mock("./account-flow.ts", async (original) => ({ ...(await original<object>()), boot }));
vi.mock("./runtime.ts", async (original) => ({
  ...(await original<object>()),
  runtime: () => Promise.resolve({ origin: "https://rime.example", transport }),
}));
const { AppState } = await import("./app.svelte.ts");

afterEach(() => {
  vi.useRealTimers();
});

test("a page opened while the server cannot store starts by itself when the server is back", async () => {
  vi.useFakeTimers();
  transport.mockImplementation(() =>
    Promise.resolve(
      Response.json({ error: { code: "unavailable", message: "" } }, { status: 503 }),
    ),
  );
  boot.mockRejectedValueOnce(new ApiFailure("unavailable"));
  const app = new AppState();
  try {
    await app.init();
    await vi.advanceTimersByTimeAsync(0);
    expect(app.phase).toBe("failed");
    expect(app.server.trouble).toBe("failing");
    transport.mockImplementation(() => Promise.resolve(new Response(null, { status: 204 })));
    boot.mockResolvedValueOnce({ kind: "none" });
    await vi.advanceTimersByTimeAsync(5000);
    expect(app.server.trouble).toBeUndefined();
    expect(app.phase).toBe("none");
    expect(boot).toHaveBeenCalledTimes(2);
  } finally {
    app.close();
  }
});
