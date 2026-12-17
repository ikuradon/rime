import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { locks } from "node:worker_threads";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { ApiClient } from "../../lib/api/index.ts";
import type * as recoveryRuntime from "../../lib/account/recovery-runtime.ts";
import Page from "./+page.svelte";

const resume = vi.hoisted(() => vi.fn<() => Promise<boolean>>());
const platform = vi.hoisted(() => ({ reason: null as "install" | "version" | null }));

vi.mock("$app/paths", () => ({ resolve: (path: string) => path }));
vi.mock("$app/navigation", () => ({ beforeNavigate: () => {}, replaceState: () => {} }));
vi.mock("../../lib/account/recovery-runtime.ts", async (original) => ({
  ...(await original<typeof recoveryRuntime>()),
  webOrigin: location.origin,
  loadKitWasm: () => Promise.resolve({}),
}));
vi.mock("../../lib/platform/requirements.ts", async (original) => ({
  ...(await original<object>()),
  unsupportedReason: () => platform.reason,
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
  platform.reason = null;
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

// t460: Safari のタブ（N）ではホームの画面を開けないので、4.7 の完了の後は「端末」へ案内する。
test.each([
  { reason: "install" as const, name: "端末一覧を開く", href: "/devices", other: "/" },
  { reason: null, name: "Rime を開く", href: "/", other: "/devices" },
])(
  "after the 4.7 recovery, reason $reason links to $href",
  async ({ reason, name, href, other }) => {
    platform.reason = reason;
    vi.stubGlobal("navigator", { locks });
    resume.mockResolvedValue(true);
    render(Page);
    await fireEvent.click(screen.getByRole("button", { name: "復旧を再開" }));
    expect(await screen.findByText("このブラウザを復旧しました。")).toBeTruthy();
    expect(screen.getByRole("link", { name }).getAttribute("href")).toBe(href);
    expect(screen.getAllByRole("link").map((link) => link.getAttribute("href"))).not.toContain(
      other,
    );
  },
);
