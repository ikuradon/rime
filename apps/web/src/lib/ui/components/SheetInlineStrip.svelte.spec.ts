/* oxlint-disable typescript/no-unsafe-type-assertion -- the sheet reads only part of its controller */
// t418: the strip at the top of a sheet leaves out only the approval the connect sheet shows inline
// (docs/ui-sheets.md 4.5). The count and the link then name the next approval, or the strip is empty.
import { cleanup, render, screen } from "@testing-library/svelte";
import { createRawSnippet, tick } from "svelte";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import type { SheetController } from "../sheet/controller.svelte.ts";
import {
  approvals,
  showInlineApproval,
  stripPending,
  type PendingApprovals,
} from "../sheet/auto-navigation.svelte.ts";
import { installDialogShim } from "./dialog-test-support.ts";

vi.mock("$app/paths", () => ({ resolve: (path: string) => path }));

import Sheet from "./Sheet.svelte";

const controller = {
  guarded: false,
  guard: null,
  notice: null,
  confirming: null,
  raise: 0,
  requestClose: vi.fn<(source: string) => void>(),
} as unknown as SheetController;
const body = createRawSnippet(() => ({ render: () => "<p>本文</p>" }));
const a = { job: "a".repeat(64), fence: 1, query: "job=a" };
const b = { job: "b".repeat(64), fence: 3, query: "job=b" };
const two: PendingApprovals = {
  count: 2,
  query: a.query,
  head: { count: 2, job: a.job, fence: a.fence },
  rows: [a, b],
};

const link = () => screen.queryByRole("link", { name: /^承認待ちが \d+ 件あります$/u });
let restore: () => void;
beforeEach(() => {
  restore = installDialogShim();
});
afterEach(() => {
  cleanup();
  restore();
  approvals.pending = undefined;
  approvals.inline = undefined;
  approvals.watching = false;
  document.body.removeAttribute("style");
});

test("only the same job and fence is left out", () => {
  expect(stripPending(two, approvals.inline)).toBe(two);
  expect(stripPending(two, { job: a.job, fence: 2 })).toBe(two);
  expect(stripPending(two, { job: a.job, fence: 1 })).toEqual({
    count: 1,
    query: b.query,
    head: { count: 1, job: b.job, fence: b.fence },
    rows: [b],
  });
  expect(stripPending({ ...two, count: 1, rows: [a] }, { job: a.job, fence: 1 })).toBeUndefined();
  // Without the full list nothing is left out.
  const { rows: _, ...headOnly } = two;
  expect(stripPending(headOnly, { job: a.job, fence: 1 })).toBe(headOnly);
});

test("the strip counts and links the next approval while one is shown inline, and returns after", async () => {
  approvals.watching = true;
  approvals.pending = two;
  render(Sheet, { controller, title: "アプリをつなぐ", children: body });
  expect(link()?.textContent?.trim()).toBe("承認待ちが 2 件あります");
  expect(link()?.getAttribute("href")).toBe("/confirm?job=a");
  const hide = showInlineApproval({ job: a.job, fence: a.fence });
  await tick();
  expect(link()?.textContent?.trim()).toBe("承認待ちが 1 件あります");
  expect(link()?.getAttribute("href")).toBe("/confirm?job=b");
  approvals.pending = { ...two, count: 1, rows: [a] };
  await tick();
  expect(link()).toBeNull();
  // The sheet closed undecided: the request is on the strip again.
  hide();
  await tick();
  expect(link()?.getAttribute("href")).toBe("/confirm?job=a");
  // A later mark is not removed by an older one.
  const first = showInlineApproval({ job: a.job, fence: a.fence });
  showInlineApproval({ job: b.job, fence: b.fence });
  first();
  expect(approvals.inline).toEqual({ job: b.job, fence: b.fence });
});
