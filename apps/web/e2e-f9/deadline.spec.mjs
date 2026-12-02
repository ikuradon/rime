/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-member-access, typescript/no-unsafe-call, typescript/no-unsafe-argument, typescript/no-unsafe-return, typescript/strict-boolean-expressions, eslint/max-lines-per-function -- Standalone Chromium fixture uses Playwright and SQLite values. */
// F9 R-b 追補 3 の直し 1（t387 の中）: 製品のビルドのまま、Playwright の時計で N の登録の期限（15 分）を過ぎる。
// 段階 C の照合を止めた間、N は期限の後に失敗の文ではなく開き直しの案内を出し、開き直しの確認は 503 の間も
// 同じ表示のまま。最初に観測してから 30 分で警告。照合の後の開き直しで H+1 を保存し、期限の後に公開の POST は送らない。
import { expect } from "@playwright/test";
import { stage, test } from "../e2e-i6/flow.mjs";
import {
  beginAndRevoke,
  button,
  incident,
  openUnconfirmed,
  OVERDUE,
  status,
} from "./hold-support.mjs";

const RECHECK = "開き直して確かめる";
const SAVED = "この端末で復旧できました。";

test("after N's registration deadline, stage C is confirmed by reopening without another publication POST", async ({
  world,
}) => {
  const { first, fixture, close } = await incident(world);
  try {
    const kit = await beginAndRevoke(world, first);
    await kit.clock.install();
    fixture.interruptReconciliation();
    const browser = await openUnconfirmed(kit, fixture);
    const published = fixture.publications();
    const sent = [];
    browser.on("request", (request) => {
      if (request.method() === "POST") sent.push(new URL(request.url()).pathname);
    });
    const recheck = button(browser, RECHECK);
    await stage(
      "past the registration deadline N shows the reopen guidance, not a failure",
      async () => {
        await browser.clock.fastForward(16 * 60_000);
        await expect(recheck).toBeVisible();
        await expect(button(browser, "確認し直す")).toHaveCount(0);
        await expect(browser.getByRole("alert")).toHaveCount(0);
      },
    );
    await stage(
      "a reopening during stage C keeps the same guidance and the 30 minutes",
      async () => {
        const [reply] = await Promise.all([
          browser.waitForResponse((response) =>
            /\/v1\/sync\/records\/after\//u.test(response.url()),
          ),
          recheck.click(),
        ]);
        expect(reply.status()).toBe(503);
        await expect(recheck).toBeEnabled();
        await expect(browser.getByRole("alert")).toHaveCount(0);
        // 押した直後にもう一度押しても、自分の前のリースに拒まれない。
        const [again] = await Promise.all([
          browser.waitForResponse((response) =>
            /\/v1\/sync\/records\/after\//u.test(response.url()),
          ),
          recheck.click(),
        ]);
        expect(again.status()).toBe(503);
        await expect(recheck).toBeEnabled();
        await expect(browser.getByRole("alert")).toHaveCount(0);
        await browser.clock.fastForward(15 * 60_000);
        await expect(browser.getByRole("alert")).toHaveText(OVERDUE);
      },
    );
    await stage("after reconciliation the reopening saves H+1 without republishing", async () => {
      fixture.allowReconciliation();
      await expect.poll(() => fixture.pending(), { timeout: 60_000 }).toBe(false);
      await recheck.click();
      await status(browser, SAVED);
      expect(fixture.publications()).toEqual(published);
      expect(sent).not.toContain("/v1/sync/epochs");
    });
  } finally {
    close();
  }
});
