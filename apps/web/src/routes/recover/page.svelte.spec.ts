import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { locks } from "node:worker_threads";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { ApiClient } from "../../lib/api/index.ts";
import type * as recoveryRuntime from "../../lib/account/recovery-runtime.ts";
import Page from "./+page.svelte";

const resume = vi.hoisted(() => vi.fn<() => Promise<boolean>>());

vi.mock("$app/paths", () => ({ resolve: (path: string) => path }));
vi.mock("$app/navigation", () => ({ beforeNavigate: () => {}, replaceState: () => {} }));
vi.mock("../../lib/account/recovery-runtime.ts", async (original) => ({
  ...(await original<typeof recoveryRuntime>()),
  webOrigin: location.origin,
  loadKitWasm: () => Promise.resolve({}),
}));
vi.mock("../../lib/account/recovery.ts", () => ({
  RecoveryBrowser: {
    open: () =>
      Promise.resolve({
        resumeRepair: () => Promise.resolve("none"),
        completeIfRevoked: resume,
        free() {},
      }),
  },
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  resume.mockReset();
});

test.each([
  {
    name: "an unavailable HTTP response",
    transport: () =>
      Promise.resolve(Response.json({ error: { code: "unavailable" } }, { status: 503 })),
    message: "復旧の引き継ぎをまだ確認できていません。キットを保管して、もう一度お試しください。",
  },
  {
    name: "a failed network request",
    transport: () => Promise.reject(new TypeError("network fixture")),
    message: "サーバーに接続できません。接続を確認して再試行してください。",
  },
])("shows the verified outcome for $name", async ({ transport, message }) => {
  vi.stubGlobal("navigator", { locks });
  const signer = { publicKey: "ab".repeat(32), signRequest: () => "test authorization" };
  const api = new ApiClient("https://rime.example", 1, signer, transport);
  resume.mockImplementation(() => api.request("GET", "/v1/sync/records/after/0"));
  render(Page);
  await fireEvent.click(screen.getByRole("button", { name: "復旧を再開" }));
  expect((await screen.findByRole("alert")).textContent?.trim()).toBe(message);
  expect(screen.getByRole("button", { name: "復旧を再開" }).hasAttribute("disabled")).toBe(false);
});
