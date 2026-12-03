/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-member-access, typescript/no-unsafe-call, typescript/no-unsafe-argument, typescript/no-unsafe-return, typescript/no-confusing-void-expression, typescript/strict-boolean-expressions -- Standalone Chromium fixture uses Playwright and SQLite values. */
// L129 の保留解除（U）と、主 DB 確定後の照合（C）。操作は実サーバの CLI と製品の Chromium を使う。
import { rm } from "node:fs/promises";
import { chromium, expect } from "@playwright/test";
import { stage, test } from "../e2e-i6/flow.mjs";
import { webOrigin } from "../e2e-i6/server.mjs";
import {
  beginAndRevoke,
  button,
  incident,
  interruptPublication,
  openUnconfirmed,
  status,
} from "./hold-support.mjs";

const UNCONFIRMED = "復旧の最後の確定を、まだ確認できていません。";
const SAVED = "この端末で復旧できました。";

test("after restart N reads the committed H+1 from its stored evidence", async ({
  world,
}, info) => {
  const { first, fixture, close } = await incident(world);
  const profile = info.outputPath("recovery-profile");
  const launch = () =>
    chromium.launchPersistentContext(profile, {
      channel: "chromium",
      args: [`--ignore-certificate-errors-spki-list=${process.env["RIME_C3_SPKI"]}`],
    });
  let nContext;
  try {
    nContext = await launch();
    const kit = await beginAndRevoke(world, first, nContext.pages()[0]);
    const head = fixture.head();
    fixture.interruptReconciliation();
    await openUnconfirmed(kit, fixture);
    const published = fixture.publications();
    expect(published).toEqual([{ id: expect.any(String), seq: head + 1 }]);

    await stage("stop N and restart the server while reconciliation fails", async () => {
      await nContext.close();
      nContext = undefined;
      await world.server.restart("shared");
      expect(fixture.pending()).toBe(true);
      expect(fixture.publications()).toEqual(published);
    });

    await stage(
      "reconcile and reopen the recovery page using the original browser storage",
      async () => {
        fixture.allowReconciliation();
        await expect.poll(() => fixture.pending(), { timeout: 60_000 }).toBe(false);
        nContext = await launch();
        const reopened = nContext.pages()[0];
        await reopened.goto(`${webOrigin}/recover`);
        await button(reopened, "復旧を再開").click();
        await status(reopened, SAVED);
        expect(fixture.publications()).toEqual(published);
        expect(fixture.head()).toBe(head + 1);
      },
    );
  } finally {
    await nContext?.close();
    await rm(profile, { recursive: true, force: true });
    close();
  }
});

test("the operator releases an unapplied held publication and N saves the same H+1", async ({
  world,
}) => {
  const { account, first, fixture, close } = await incident(world);
  try {
    const kit = await beginAndRevoke(world, first);
    const head = fixture.head();
    const browser = await interruptPublication(kit, fixture);
    await stage("structural retries leave the main head at H and hold the candidate", async () => {
      fixture.breakRetries();
      await expect.poll(() => fixture.held(), { timeout: 60_000 }).toBe(true);
      fixture.restoreRound();
      expect(fixture.publications()).toEqual([]);
      expect(fixture.head()).toBe(head);
      await status(browser, UNCONFIRMED);
    });

    await stage(
      "repair release publishes exactly once and N confirms the saved response",
      async () => {
        fixture.allowPublication();
        const released = await world.server.repairRelease(account);
        expect(released).toContain("Repair publication verified and reconciled.");
        expect(fixture.pending()).toBe(false);
        expect(fixture.held()).toBe(false);
        const published = fixture.publications();
        expect(published).toEqual([{ id: expect.any(String), seq: head + 1 }]);
        await button(browser, "確認し直す").click();
        await status(browser, SAVED);
        expect(fixture.publications()).toEqual(published);
      },
    );
  } finally {
    close();
  }
});

test("a committed publication stays closed during failed reconciliation and opens without republishing", async ({
  world,
}) => {
  const { first, fixture, close } = await incident(world);
  try {
    const kit = await beginAndRevoke(world, first);
    const head = fixture.head();
    fixture.interruptReconciliation();
    const browser = await openUnconfirmed(kit, fixture);
    const published = fixture.publications();
    expect(published).toEqual([{ id: expect.any(String), seq: head + 1 }]);
    await stage("an HTTP retry and a server restart still cannot reconcile stage C", async () => {
      const [retry] = await Promise.all([
        browser.waitForResponse(
          (response) =>
            response.request().method() === "POST" && response.url().endsWith("/v1/sync/epochs"),
        ),
        button(browser, "確認し直す").click(),
      ]);
      expect(retry.status()).toBe(503);
      await world.server.restart("shared");
      expect(fixture.pending()).toBe(true);
      expect(fixture.publications()).toEqual(published);
      await status(browser, UNCONFIRMED);
    });

    await stage("reconciliation reopens the same publication and N saves it", async () => {
      fixture.allowReconciliation();
      await expect.poll(() => fixture.pending(), { timeout: 60_000 }).toBe(false);
      await button(browser, "確認し直す").click();
      await status(browser, SAVED);
      expect(fixture.publications()).toEqual(published);
      expect(fixture.head()).toBe(head + 1);
    });
  } finally {
    close();
  }
});
