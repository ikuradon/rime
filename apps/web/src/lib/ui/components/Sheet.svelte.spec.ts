/* oxlint-disable typescript/no-unsafe-type-assertion -- the sheet reads only part of its controller */
// シートの部品（jsdom の薄い差し替え。docs/ui-sheets.md 6.1）。開閉と履歴の動きは Playwright（apps/web/e2e）で見る。
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { createRawSnippet, tick } from "svelte";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import type { SheetController, SheetGuard } from "../sheet/controller.svelte.ts";
import { installDialogShim, pressEscape } from "./dialog-test-support.ts";

vi.mock("$app/paths", () => ({ resolve: (path: string) => path }));

import Sheet from "./Sheet.svelte";

const guard: SheetGuard = {
  stage: "running",
  reason: "照合中は、下に引いても外を押しても閉じません。",
  closeLabel: "中止",
  title: "照合を中止しますか？",
  body: "中止すると、この照合は続けられません。",
  stay: "照合を続ける",
  leave: "中止して閉じる",
};

function controller(overrides: Partial<SheetController> = {}) {
  return {
    guarded: false,
    guard: null,
    notice: null,
    confirming: null,
    raise: 0,
    requestClose: vi.fn<(source: string) => void>(),
    dialogClosed: vi.fn<(reopen: () => void) => void>(),
    stay: vi.fn<() => void>(),
    leave: vi.fn<() => void>(),
    confirmClosed: vi.fn<() => void>(),
    ...overrides,
  } as unknown as SheetController & {
    requestClose: ReturnType<typeof vi.fn>;
  };
}

const body = createRawSnippet(() => ({ render: () => "<p>本文</p>" }));
let restore: () => void;

beforeEach(() => {
  restore = installDialogShim();
});
afterEach(() => {
  cleanup();
  restore();
  document.body.removeAttribute("style");
});

test("opens as a modal dialog named by its heading, focuses the heading and locks the page", () => {
  const sheets = controller();
  render(Sheet, { controller: sheets, title: "端末の追加", children: body });
  const dialog = screen.getByRole("dialog", { name: "端末の追加" });
  expect(dialog.hasAttribute("open")).toBe(true);
  expect(document.activeElement).toBe(screen.getByRole("heading", { name: "端末の追加" }));
  expect(document.body.style.position).toBe("fixed");
  cleanup();
  expect(document.body.getAttribute("style")).toBeNull();
});

test("passes where a close came from: ×, Esc (cancel is prevented) and the backdrop", async () => {
  const sheets = controller();
  render(Sheet, { controller: sheets, title: "復旧キット", children: body });
  await fireEvent.click(screen.getByRole("button", { name: "閉じる" }));
  const dialog = screen.getByRole<HTMLDialogElement>("dialog");
  pressEscape(dialog);
  expect(dialog.hasAttribute("open")).toBe(true);
  await fireEvent.click(dialog, { clientX: -10, clientY: -10 });
  expect(sheets.requestClose.mock.calls).toEqual([["close"], ["escape"], ["backdrop"]]);
});

test("a guard replaces × with its label and shows the reason line and the confirm window", async () => {
  const sheets = controller({
    guarded: true,
    guard,
    notice: guard.reason,
    confirming: { source: "close", guard },
  });
  render(Sheet, { controller: sheets, title: "端末の追加", children: body });
  await tick();
  expect(screen.getByRole("button", { name: "中止" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "閉じる" })).toBeNull();
  expect(screen.getByRole("status").textContent).toBe(guard.reason);
  const confirm = screen.getByRole("alertdialog", { name: guard.title });
  expect(confirm.getAttribute("aria-describedby")).toBe(screen.getByText(guard.body).id);
  expect(document.activeElement).toBe(screen.getByRole("button", { name: guard.stay }));
});

test("a locked guard (an operation in progress) draws no close button; Esc, backdrop and drag still go to the controller, which refuses them", async () => {
  const locked: SheetGuard = {
    ...guard,
    stage: "sas:1:verified",
    closeLabel: "",
    reason: "追加を進めている間は、閉じられません。",
    lock: true,
  };
  const sheets = controller({ guarded: true, guard: locked });
  render(Sheet, { controller: sheets, title: "端末の追加", children: body });
  await tick();
  for (const name of ["閉じる", "閉じる…", "中止"])
    expect(screen.queryByRole("button", { name })).toBeNull();
  expect(document.querySelector(".sheet-close")).toBeNull();
  const dialog = screen.getByRole<HTMLDialogElement>("dialog");
  pressEscape(dialog);
  await fireEvent.click(dialog, { clientX: -10, clientY: -10 });
  expect(sheets.requestClose.mock.calls).toEqual([["escape"], ["backdrop"]]);
});
