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

// t479: Safari のタブの文書が読み直されると、完了の表示は消えて新規の状態に戻る。復旧はタブの保存に残るので、
// 新規の状態にも「端末」への道を出す。完了したとは言わない（L73）。
const RECOVERED_HINT = "このブラウザの復旧がすでに終わっている場合は、端末一覧を開いてください。";

test("a Safari tab at the fresh state offers the device list without claiming the recovery finished", () => {
  platform.reason = "install";
  render(Page);
  expect(screen.getByText(RECOVERED_HINT)).toBeTruthy();
  expect(screen.getByRole("link", { name: "端末一覧を開く" }).getAttribute("href")).toBe(
    "/devices",
  );
  expect(
    screen.getByText(
      "使用したキットがすでに失効している場合は、このブラウザで復旧を再開できます。",
    ),
  ).toBeTruthy();
  expect(screen.getByRole("button", { name: "復旧を再開" })).toBeTruthy();
  expect(screen.queryByText("このブラウザを復旧しました。")).toBeNull();
});

test.each([{ reason: null }, { reason: "version" as const }])(
  "a browser with reason $reason shows no device-list link at the fresh state",
  ({ reason }) => {
    platform.reason = reason;
    render(Page);
    expect(screen.queryByText(RECOVERED_HINT)).toBeNull();
    expect(screen.queryByRole("link", { name: "端末一覧を開く" })).toBeNull();
    expect(screen.getByRole("button", { name: "復旧を再開" })).toBeTruthy();
  },
);

test("a Safari tab shows the hint only at the fresh state, not while running, after a failed check or when done", async () => {
  platform.reason = "install";
  vi.stubGlobal("navigator", { locks });
  resume.mockResolvedValueOnce(false);
  render(Page);
  await fireEvent.click(screen.getByRole("button", { name: "復旧を再開" }));
  expect(await screen.findByText(/使用したキットの失効を確認できませんでした/u)).toBeTruthy();
  expect(screen.queryByText(RECOVERED_HINT)).toBeNull();
  expect(screen.queryByRole("link", { name: "端末一覧を開く" })).toBeNull();

  const running = Promise.withResolvers<boolean>();
  resume.mockReturnValueOnce(running.promise);
  await fireEvent.click(screen.getByRole("button", { name: "復旧を再開" }));
  expect(screen.queryByText(RECOVERED_HINT)).toBeNull();
  expect(screen.queryByRole("link", { name: "端末一覧を開く" })).toBeNull();

  running.resolve(true);
  expect(await screen.findByText("このブラウザを復旧しました。")).toBeTruthy();
  expect(screen.queryByText(RECOVERED_HINT)).toBeNull();
  expect(screen.getAllByRole("link", { name: "端末一覧を開く" })).toHaveLength(1);
});
