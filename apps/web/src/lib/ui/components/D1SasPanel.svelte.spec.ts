/* oxlint-disable typescript/no-unsafe-type-assertion -- the panel reads only part of the attempt's account */
// oxlint-disable import/max-dependencies -- Exercise the actual attempt, acquisition failure and comparison components.
// D1 の照合の欄（docs/ui-s5-plan.md 8.2 の 5・15、7 章）。表示だけ: 止めるのは制御の確かめの窓（`requestClose("stop")`）。
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { flushSync } from "svelte";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { shownEmoji } from "../../pairing/emoji.ts";
import type { SasView } from "../../pairing/sas-driver.ts";
import { SasFirstFailure } from "../../pairing/sas-start.ts";
import type { Account } from "../account-flow.ts";
import { D1SasAttempt, SAS_TEXT } from "../d1-sas-attempt.svelte.ts";
import { SasEnded, type SasUi } from "../sas-flow.ts";
import D1SasPanel from "./D1SasPanel.svelte";
import SasComparison from "./SasComparison.svelte";

afterEach(cleanup);

const emoji = shownEmoji(Uint8Array.of(1, 2, 3, 4, 5, 6, 7));

function make() {
  const attempt = new D1SasAttempt(
    { accountId: "a".repeat(64) } as unknown as Account,
    new AbortController().signal,
    {
      read: () => Promise.reject(new Error("unused")),
      display: () => Promise.resolve(false),
      current: () => {},
    },
  );
  const result = Promise.withResolvers<void>();
  let ui: SasUi | undefined;
  const reject = vi.fn<() => void>();
  void attempt
    .run((given) => {
      ui = given;
      return result.promise;
    })
    .catch(() => {});
  const controller = { requestClose: vi.fn<(source: string) => void>() };
  const onReset = vi.fn<() => void>();
  render(D1SasPanel, { attempt, controller, onReset });
  const show = (phase: SasView["phase"], reason?: SasView["reason"]) => {
    flushSync(() => {
      ui?.onView({
        phase,
        sid: "ab".repeat(16),
        emoji: phase === "waiting" ? undefined : emoji,
        reason,
      });
    });
  };
  return {
    attempt,
    controller,
    onReset,
    reject,
    show,
    controls() {
      flushSync(() => {
        ui?.onControls({ confirm: () => Promise.resolve(), reject, remainingMs: () => 60_000 });
      });
    },
    result,
  };
}

test("each stage's button goes through the sheet's confirm window; verified says 中止する and never 閉じる…", async () => {
  const t = make();
  expect(screen.getByRole("status").textContent).toBe("照合の準備中です。");
  await fireEvent.click(screen.getByRole("button", { name: "中止する" }));
  t.show("waiting");
  t.controls();
  await fireEvent.click(screen.getByRole("button", { name: "中止する" }));
  t.show("comparing");
  await fireEvent.click(screen.getByRole("button", { name: "違う・中止" }));
  // 「違う・中止」だけは確かめずに止める（制御を通らない）。
  expect(t.reject).toHaveBeenCalledTimes(1);
  expect(t.controller.requestClose.mock.calls).toEqual([["stop"], ["stop"]]);
  const v = make();
  v.show("waiting");
  v.controls();
  v.show("comparing");
  v.show("waiting-mac");
  v.show("verified");
  // Owner decision 2026-12-06: while the addition continues there is no close label, only 中止する.
  expect(screen.queryByRole("button", { name: "閉じる…" })).toBeNull();
  expect(screen.queryByRole("button", { name: "閉じる" })).toBeNull();
  await fireEvent.click(screen.getByRole("button", { name: "中止する" }));
  expect(v.controller.requestClose.mock.calls).toEqual([["stop"]]);
});

test("D2 keeps 中止する on the verified screen (the default)", () => {
  render(SasComparison, {
    role: "d2",
    view: { phase: "verified", sid: "ab".repeat(16), emoji, reason: undefined },
    remainingSeconds: 0,
    onMatch: vi.fn<() => void>(),
    onDifferent: vi.fn<() => void>(),
    onCancel: vi.fn<() => void>(),
  });
  expect(screen.getByRole("button", { name: "中止する" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "閉じる…" })).toBeNull();
});

test("success: the added text right under the heading with focus, 閉じる, and no 照合画面を閉じる (7 章)", async () => {
  const t = make();
  t.show("waiting");
  t.controls();
  t.show("comparing");
  t.show("waiting-mac");
  t.show("verified");
  t.result.resolve();
  await t.attempt.ran;
  flushSync();
  const added = await screen.findByRole("status");
  expect(added.textContent).toBe("端末が追加されました。");
  await waitFor(() => {
    expect(document.activeElement).toBe(added);
  });
  expect(screen.queryByRole("button", { name: "照合画面を閉じる" })).toBeNull();
  await fireEvent.click(screen.getByRole("button", { name: "閉じる" }));
  expect(t.controller.requestClose.mock.calls).toEqual([["close"]]);
});

test("R3: after a failure terminal the reason shows, but 照合画面を閉じる waits for run to return", async () => {
  const t = make();
  t.show("waiting");
  t.controls();
  t.show("aborted", "expired");
  expect(t.attempt.stage).toBe("ending");
  expect(screen.getByRole("alert").textContent).toBe(
    "10 分が過ぎました。最初からやり直してください。",
  );
  expect(screen.queryByRole("button", { name: "照合画面を閉じる" })).toBeNull();
  t.result.reject(new SasEnded("expired"));
  await t.attempt.ran;
  flushSync();
  await fireEvent.click(await screen.findByRole("button", { name: "照合画面を閉じる" }));
  expect(t.onReset).toHaveBeenCalledTimes(1);
  await waitFor(() => {
    expect(document.activeElement).toBe(screen.getByRole("alert"));
  });
});

test("F4: the focused failure alert includes the confirmed slot return", async () => {
  const t = make();
  t.result.reject(new SasFirstFailure("missing", true));
  await t.attempt.ran;
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("中継でこの照合コードの試行を確認できませんでした。");
  expect(alert.textContent).toContain(SAS_TEXT.slotReturned);
  await waitFor(() => {
    expect(document.activeElement).toBe(alert);
  });
});

// Owner decision 2026-12-06: no close while the addition continues; after 中止する the panel waits, and offers a way out only
// when the stop could not be confirmed within the bound.
function verifiedPanel() {
  const t = make();
  t.show("waiting");
  t.controls();
  t.show("comparing");
  t.show("waiting-mac");
  t.show("verified");
  return t;
}

test("stopping: the stop button goes away and the panel says only that the stop is under way", () => {
  const t = verifiedPanel();
  flushSync(() => {
    t.attempt.stop();
  });
  expect(screen.getByRole("status").textContent).toBe(SAS_TEXT.stoppingAfterVerified);
  expect(screen.queryByRole("button")).toBeNull();
});

test("escape hatch: after the bound the panel says the stop was not confirmed and offers 閉じる", async () => {
  const t = verifiedPanel();
  flushSync(() => {
    t.attempt.stop();
    t.attempt.stopOverdue = true;
  });
  expect(screen.getByRole("alert").textContent).toBe(SAS_TEXT.stopUnconfirmed);
  await fireEvent.click(screen.getByRole("button", { name: "閉じる" }));
  expect(t.controller.requestClose.mock.calls).toEqual([["close"]]);
});

test("after the stop is confirmed the panel gives the way back (照合画面を閉じる) with the stopped text", async () => {
  const t = verifiedPanel();
  flushSync(() => {
    t.attempt.stop();
  });
  t.result.reject(t.attempt.signal.reason);
  await t.attempt.ran;
  flushSync();
  expect(screen.getAllByRole("alert").map((line) => line.textContent?.trim())).toContain(
    SAS_TEXT.stoppedAfterVerified,
  );
  expect(screen.getByRole("button", { name: "照合画面を閉じる" })).toBeTruthy();
});
