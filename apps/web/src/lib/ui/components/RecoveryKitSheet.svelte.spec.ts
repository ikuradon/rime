/* oxlint-disable typescript/no-unsafe-type-assertion -- the sheet reads only part of its controller */
// 復旧キットのシートの文（docs/ui-sheets.md 1 章、模型 a13）。開閉と履歴は Playwright（e2e/sheet-kit.spec.ts）で見る。
import { cleanup, render, screen, within } from "@testing-library/svelte";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import type { SheetController } from "../sheet/controller.svelte.ts";
import { installDialogShim } from "./dialog-test-support.ts";

vi.mock("$app/paths", () => ({ resolve: (path: string) => path }));
vi.mock("../../account/recovery-runtime.ts", () => ({ kitOrigin: "https://kit.example" }));

import RecoveryKitSheet from "./RecoveryKitSheet.svelte";

const controller = {
  guarded: false,
  guard: null,
  notice: null,
  confirming: null,
  raise: 0,
  requestClose: vi.fn<(source: string) => void>(),
} as unknown as SheetController;
let restore: () => void;

beforeEach(() => {
  restore = installDialogShim();
});
afterEach(() => {
  cleanup();
  restore();
  document.body.removeAttribute("style");
});

test("from home with no kit: warns, explains, links to the devices page and the kit page", () => {
  render(RecoveryKitSheet, { controller, count: 0 });
  const sheet = screen.getByRole("dialog", { name: "復旧キット" });
  expect(within(sheet).getByText("まだありません")).toBeTruthy();
  expect(within(sheet).getByText(/古いキットは\s*72 時間後に失効します。/u)).toBeTruthy();
  expect(within(sheet).getByRole("link", { name: "端末のページを開く" }).getAttribute("href")).toBe(
    "/devices",
  );
  const kit = within(sheet).getByRole("link", { name: "キットのページを開く" });
  expect(kit.getAttribute("href")).toBe("https://kit.example");
  expect(kit.getAttribute("target")).toBe("_blank");
  expect(kit.getAttribute("rel")).toBe("noopener noreferrer");
});

test("on the devices page with kits: counts them and points at this page's add form", () => {
  render(RecoveryKitSheet, { controller, count: 2, onDevicesPage: true });
  const sheet = screen.getByRole("dialog", { name: "復旧キット" });
  expect(within(sheet).getByText("登録している復旧キット: 2 件")).toBeTruthy();
  expect(within(sheet).queryByText("まだありません")).toBeNull();
  expect(within(sheet).queryByRole("link", { name: "端末のページを開く" })).toBeNull();
  expect(
    within(sheet).getByText(/このシートを閉じて、このページの「端末を追加する」/u),
  ).toBeTruthy();
  expect(within(sheet).queryByText(/端末のページの「端末を追加する」/u)).toBeNull();
});

test("in the iPhone home-screen app: shows the address to open in Safari instead of a link over Rime", () => {
  vi.stubGlobal("navigator", {
    userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X)",
    standalone: true,
  });
  try {
    render(RecoveryKitSheet, { controller, count: 0, onDevicesPage: true });
    const sheet = screen.getByRole("dialog", { name: "復旧キット" });
    expect(within(sheet).queryByRole("link")).toBeNull();
    expect(within(sheet).getByText("https://kit.example")).toBeTruthy();
    expect(within(sheet).getByRole("button", { name: "アドレスをコピー" })).toBeTruthy();
    expect(within(sheet).getByText(/タブを閉じると、新しいコードで最初からやり直し/u)).toBeTruthy();
    expect(within(sheet).getByText(/パソコンのブラウザで/u)).toBeTruthy();
  } finally {
    vi.unstubAllGlobals();
  }
});

test("when the kit count cannot be read, says neither 'none yet' nor a count (L73)", () => {
  render(RecoveryKitSheet, { controller, count: undefined });
  const sheet = screen.getByRole("dialog", { name: "復旧キット" });
  expect(within(sheet).queryByText(/まだありません|登録している復旧キット/u)).toBeNull();
  expect(within(sheet).getByRole("link", { name: "キットのページを開く" })).toBeTruthy();
});
