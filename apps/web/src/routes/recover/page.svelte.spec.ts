import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { locks } from "node:worker_threads";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { ApiClient, ApiFailure } from "../../lib/api/index.ts";
import type * as recoveryFlow from "../../lib/account/recovery-flow.ts";
import type * as recoveryRuntime from "../../lib/account/recovery-runtime.ts";
import { acquireRegistration, Connection, saveDeviceKey } from "../../lib/storage/index.ts";
import { bytes, freshFactory, hex } from "../../lib/storage/test-support.ts";
import Page from "./+page.svelte";

const resume = vi.hoisted(() => vi.fn<() => Promise<boolean>>());
const opening = vi.hoisted(() => vi.fn<() => Promise<void>>(() => Promise.resolve()));
const publishing = vi.hoisted(() => vi.fn<() => Promise<void>>(() => new Promise(() => {})));
const platform = vi.hoisted(() => ({ reason: null as "install" | "version" | null }));

const revoked = vi.hoisted(() => vi.fn<() => Promise<boolean>>(() => Promise.resolve(false)));

vi.mock("../../lib/account/own-revocation.ts", () => ({ revokedAfterRefusal: revoked }));
vi.mock("$app/paths", () => ({ resolve: (path: string) => path }));
vi.mock("$app/navigation", () => ({ beforeNavigate: () => {}, replaceState: () => {} }));
vi.mock("../../lib/account/recovery-runtime.ts", async (original) => ({
  ...(await original<typeof recoveryRuntime>()),
  webOrigin: location.origin,
  apiOrigin: location.origin,
  loadKitWasm: () => Promise.resolve({}),
}));
// キットの窓との最初のやり取りは済んだことにし、新しいキットの受け取りは終わらないままにする。
vi.mock("../../lib/account/recovery-flow.ts", async (original) => ({
  ...(await original<typeof recoveryFlow>()),
  acceptPopup: () => Promise.resolve(),
  publishReplacement: () => publishing(),
}));
vi.mock("../../lib/platform/requirements.ts", async (original) => ({
  ...(await original<object>()),
  unsupportedReason: () => platform.reason,
}));
// 復旧の続き（RecoverySteps）は、認証済みの一覧を読めない起動の失敗のままにする。
vi.mock("../../lib/ui/app.svelte.ts", () => ({
  app: { phase: "failed", failure: "接続できません。", init: () => Promise.resolve() },
}));
vi.mock("../../lib/account/recovery.ts", () => ({
  RecoveryBrowser: {
    open: async () => {
      await opening();
      return {
        resumeRepair: () => Promise.resolve("none"),
        completeIfRevoked: resume,
        free() {},
      };
    },
  },
}));

/** The storage of a browser whose recovery began: `RecoveryBrowser.open` saves its key before it returns. */
async function begun(): Promise<void> {
  vi.stubGlobal("indexedDB", freshFactory());
  vi.stubGlobal("navigator", { locks });
  const db = new Connection();
  const lease = await acquireRegistration(db, { kind: "recover", origin: location.origin });
  await saveDeviceKey(lease.writer, hex(1), bytes(2));
  await lease.end();
  db.close();
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  resume.mockReset();
  opening.mockReset().mockResolvedValue();
  revoked.mockReset().mockResolvedValue(false);
  publishing.mockReset().mockReturnValue(new Promise(() => {}));
  platform.reason = null;
  location.hash = "";
  window.opener = null;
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
  await begun();
  const signer = { publicKey: "ab".repeat(32), signRequest: () => "test authorization" };
  const api = new ApiClient("https://rime.example", 1, signer, transport);
  resume.mockImplementation(() => api.request("GET", "/v1/sync/records/after/0"));
  render(Page);
  await fireEvent.click(screen.getByRole("button", { name: "復旧を再開" }));
  expect((await screen.findByRole("alert")).textContent?.trim()).toBe(message);
  expect(screen.getByRole("button", { name: "復旧を再開" }).hasAttribute("disabled")).toBe(false);
});

// t513: 完了の後は、失くした端末の失効から始まる続きの手順に移り、それを飛ばす案内を出さない。一覧を読めなければ、
// 失くした端末について何も確かめられていないと言う。記録へのリンク（t580）は、開けない Safari のタブには出さない。
test.each([
  { reason: "install" as const, links: [] },
  { reason: null, links: ["通知の診断"] },
])(
  "after the 4.7 recovery, reason $reason goes on with the steps and claims nothing about an unread list",
  async ({ reason, links }) => {
    platform.reason = reason;
    vi.stubGlobal("navigator", { locks });
    resume.mockResolvedValue(true);
    render(Page);
    await fireEvent.click(screen.getByRole("button", { name: "復旧を再開" }));
    expect(await screen.findByText("このブラウザを復旧しました。")).toBeTruthy();
    expect((await screen.findByRole("alert")).textContent).toContain(
      "失くした端末が今も有効かどうかは、確かめられていません。",
    );
    expect(screen.queryAllByRole("link").map((link) => link.textContent)).toEqual(links);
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
  expect(screen.queryByRole("link", { name: "端末一覧を開く" })).toBeNull();
});

/** キットのページが開いた窓として開く。 */
function fromKitPage(prefix = ""): void {
  vi.stubGlobal("navigator", { locks });
  window.opener = { closed: false, postMessage: () => {} };
  location.hash = `${prefix}${"ab".repeat(32)}`;
  render(Page);
}

const START_AGAIN = /このブラウザには、まだ復旧のデータを保存していません。やり直すには、/u;

// t549: 始める前に止まった復旧には、再開できるものが無い。押しても同じ失敗になるボタンを出さない。
test("a first recovery that ended before anything was saved says so and sends the user back to the kit page", async () => {
  vi.stubGlobal("indexedDB", freshFactory());
  opening.mockRejectedValue(new DOMException("aborted", "AbortError"));
  fromKitPage();
  expect((await screen.findByRole("alert")).textContent).toBe("復旧を始められませんでした。");
  expect(screen.getByText(START_AGAIN)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "復旧を再開" })).toBeNull();
  expect(screen.getByRole("link", { name: "復旧キットのページを開く" })).toBeTruthy();
});

test("resuming where nothing was started does not claim that a device is saved here", async () => {
  vi.stubGlobal("indexedDB", freshFactory());
  vi.stubGlobal("navigator", { locks });
  opening.mockRejectedValue(new ApiFailure("conflict"));
  render(Page);
  await fireEvent.click(screen.getByRole("button", { name: "復旧を再開" }));
  expect((await screen.findByRole("alert")).textContent).toBe(
    "このブラウザに、途中の復旧はありません。",
  );
  expect(screen.getByText(START_AGAIN)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "復旧を再開" })).toBeNull();
});

test("a failure with a device key in the storage keeps the way to resume", async () => {
  await begun();
  opening.mockRejectedValue(new DOMException("aborted", "AbortError"));
  fromKitPage();
  expect(await screen.findByRole("alert")).toBeTruthy();
  expect(screen.getByRole("button", { name: "復旧を再開" })).toBeTruthy();
  expect(screen.queryByText(START_AGAIN)).toBeNull();
});

const KIT_REVOKED = /キットが失効しています/u;

async function refusedResume(): Promise<void> {
  await begun();
  opening.mockRejectedValue(new ApiFailure("forbidden", 403));
  render(Page);
  await fireEvent.click(screen.getByRole("button", { name: "復旧を再開" }));
}

test("a browser whose device was revoked says that, not that the kit may be revoked", async () => {
  revoked.mockResolvedValue(true);
  await refusedResume();
  expect((await screen.findByRole("alert")).textContent).toContain(
    "このブラウザの端末は失効しているため、続きから再開できません。",
  );
  expect(screen.queryByText(KIT_REVOKED)).toBeNull();
  expect(screen.queryByRole("button", { name: "復旧を再開" })).toBeNull();
  expect(screen.getByRole("link", { name: "復旧キットのページを開く" })).toBeTruthy();
});

test("a refusal that could not be checked blames the connection, not the kit", async () => {
  revoked.mockRejectedValue(new ApiFailure("network"));
  await refusedResume();
  expect((await screen.findByRole("alert")).textContent).toContain("サーバーに接続できません。");
  expect(screen.queryByText(KIT_REVOKED)).toBeNull();
  expect(screen.getByRole("button", { name: "復旧を再開" })).toBeTruthy();
});

test("while the kit page waits for the saved file, the tab in front names that page", async () => {
  resume.mockResolvedValue(true);
  fromKitPage("replace-");
  expect(
    await screen.findByText(/^キットのページのタブに戻り、そこに出る案内のとおりに/u),
  ).toBeTruthy();
});

test("a browser revoked while its new kit is published is told that, not that the kit is registered", async () => {
  resume.mockResolvedValue(true);
  publishing.mockRejectedValue(new ApiFailure("forbidden", 403));
  revoked.mockResolvedValue(true);
  fromKitPage("replace-");
  expect((await screen.findByRole("alert")).textContent).toContain(
    "このブラウザの端末は失効しているため",
  );
  expect(screen.queryByText(/新しいキットを登録しました/u)).toBeNull();
  expect(screen.getByRole("link", { name: "復旧キットのページを開く" })).toBeTruthy();
});
