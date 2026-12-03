// 操作ごとの通知の、最新の復旧に束縛されていない写しの文（F9 R-b 追補 5、docs/i6-log-repair.md の L73 の表）。
// 続ける操作（ボタン）を出さず、この操作の結果（止まった・付与した）を言わない。写しを消せたかで文を分ける。
import { cleanup, render, screen } from "@testing-library/svelte";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { REPAIRED, REPAIRED_KEPT, STOPPED, UNKNOWN_OUTCOME } from "../client-approval-text.ts";
import ClientNotices from "./ClientNotices.svelte";

afterEach(cleanup);

const client = "ab".repeat(32);

test.each([
  ["single", "repaired", { single: true }, REPAIRED, REPAIRED_KEPT],
  [
    "two-step narrowing",
    "repaired",
    { single: false, testid: "earlier-narrowing" as const },
    REPAIRED,
    REPAIRED_KEPT,
  ],
  ["single", "repaired_kept", { single: true }, REPAIRED_KEPT, REPAIRED],
  [
    "two-step narrowing",
    "repaired_kept",
    { single: false, testid: "earlier-narrowing" as const },
    REPAIRED_KEPT,
    REPAIRED,
  ],
] as const)(
  "the %s notice in phase %s says only what was verified",
  (_, phase, shape, shown, hidden) => {
    render(ClientNotices, {
      props: {
        place: "list",
        client,
        entry: { phase },
        busy: false,
        shared: true,
        listFailed: false,
        onresume: vi.fn<(client: string) => void>(),
        ondiscard: vi.fn<() => void>(),
        ...shape,
      },
    });
    const text = document.body.textContent;
    expect(text).toContain(shown);
    expect(text).not.toContain(hidden);
    expect(text).not.toContain(STOPPED);
    expect(text).not.toContain(UNKNOWN_OUTCOME);
    expect(screen.queryByRole("button")).toBeNull();
  },
);
