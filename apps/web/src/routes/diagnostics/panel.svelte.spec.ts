// 通知の診断の中身を、通知の設定のシートの形（`sheet`）で描いたとき（docs/ui-sheets.md 3.5）。ページの形の試験は
// page.svelte.spec.ts（R1d-1）のまま。シートの形は記録を畳み、試験の通知の着地の問い合わせを読まない・消さない。
import { cleanup, render, screen } from "@testing-library/svelte";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { Connection } from "../../lib/storage/connection.ts";
import { WorkerDiagnostics } from "../../lib/worker/diagnostics.ts";
import { freshFactory } from "../../lib/storage/test-support.ts";

const id = "b5529ad7-c06f-46c8-8db4-3f4779c1321c";
const page = vi.hoisted(() => ({ url: new URL("https://rime.example/"), state: {} }));
const replaceState = vi.hoisted(() => vi.fn<(url: string, state: unknown) => void>());
vi.mock("$app/state", () => ({ page }));
vi.mock("$app/navigation", () => ({ replaceState }));
vi.mock("$app/paths", () => ({ resolve: (url: string) => url }));
vi.mock("../../lib/ui/app.svelte.ts", () => ({ app: {} }));

beforeEach(() => {
  replaceState.mockClear();
  page.url = new URL(
    `https://rime.example/settings/notifications?sheet=diagnostics&tap=1&variant=v6&probe=${id}`,
  );
  vi.stubGlobal("indexedDB", freshFactory());
  vi.stubGlobal("Notification", { permission: "granted" });
  const worker = Object.assign(new EventTarget(), {
    controller: null,
    getRegistrations: () => Promise.resolve([]),
    getRegistration: () =>
      Promise.resolve({ active: {}, showNotification: vi.fn<() => Promise<void>>() }),
  });
  vi.stubGlobal("navigator", { serviceWorker: worker });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test("the default build folds the records and has no probe controls in the sheet", async () => {
  const db = new Connection();
  try {
    const diagnostics = new WorkerDiagnostics(db);
    diagnostics.local("approval-landed", { job: "c".repeat(64) });
    await diagnostics.flush();
  } finally {
    db.close();
  }
  const { default: Panel } = await import("./DiagnosticsPanel.svelte");
  render(Panel, { sheet: true });
  const summary = await screen.findByText("記録 1 件");
  expect(summary.closest("details")?.open).toBe(false);
  expect(screen.getByLabelText("サービスワーカーの記録").textContent).toContain("approval-landed");
  expect(screen.queryByText(/試験の通知/u)).toBeNull();
  expect(screen.queryByRole("button", { name: "試験通知を出す" })).toBeNull();
});

test("a held-event row shows the transactions it names, in the page and in the copy text", async () => {
  const db = new Connection();
  const txs = "job-fence:rw:meta+approval_mailbox:792870,-:ro:approval_mailbox:3100,rest=2";
  try {
    const diagnostics = new WorkerDiagnostics(db);
    diagnostics.local("approval-landed", { job: "c".repeat(64), txs });
    await diagnostics.flush();
  } finally {
    db.close();
  }
  const { default: Panel } = await import("./DiagnosticsPanel.svelte");
  render(Panel, { sheet: true });
  await screen.findByText("記録 1 件");
  expect(screen.getByLabelText("サービスワーカーの記録").textContent).toContain(`txs=${txs}`);
});

test("the probe build shows the folded controls but never reads or clears the landing query", async () => {
  vi.stubGlobal("RIME_NOTIFICATION_PROBE", true);
  const { default: Panel } = await import("./DiagnosticsPanel.svelte");
  render(Panel, { sheet: true });
  const button = await screen.findByRole("button", { name: "試験通知を出す" });
  expect(button.closest("details")?.querySelector("summary")?.textContent).toBe(
    "試験の通知（検証ビルドだけ）",
  );
  await screen.findByText(/registrations 0/u);
  // 着地の問い合わせ（tap・variant・probe）はページの形だけが読む。
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 50);
  });
  expect(screen.queryByText("試験通知から開きました。")).toBeNull();
  expect(screen.getByLabelText("サービスワーカーの記録").textContent).not.toContain("probe-landed");
  expect(replaceState).not.toHaveBeenCalled();
});
