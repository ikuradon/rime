// 操作ごとの通知の、最新の復旧に束縛されていない写しの文（F9 R-b 追補 5、docs/i6-log-repair.md の L73 の表）。
// 続ける操作（ボタン）を出さず、この操作の結果（止まった・付与した）を言わない。
import { cleanup, render, screen } from "@testing-library/svelte";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { REPAIRED, STOPPED, UNKNOWN_OUTCOME } from "../client-approval-text.ts";
import ClientNotices from "./ClientNotices.svelte";

afterEach(cleanup);

const client = "ab".repeat(32);

test.each([
  ["single", { single: true }],
  ["two-step narrowing", { single: false, testid: "earlier-narrowing" as const }],
])(
  "the %s notice of a copy not bound to the latest repair says only what was verified",
  (_, shape) => {
    render(ClientNotices, {
      props: {
        place: "list",
        client,
        entry: { phase: "repaired" },
        busy: false,
        shared: true,
        listFailed: false,
        onresume: vi.fn<(client: string) => void>(),
        ondiscard: vi.fn<() => void>(),
        ...shape,
      },
    });
    const text = document.body.textContent;
    expect(text).toContain(REPAIRED);
    expect(text).not.toContain(STOPPED);
    expect(text).not.toContain(UNKNOWN_OUTCOME);
    expect(screen.queryByRole("button")).toBeNull();
  },
);
