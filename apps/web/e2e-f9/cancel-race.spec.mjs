/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-member-access, typescript/no-unsafe-call, typescript/no-unsafe-argument, typescript/no-unsafe-return, typescript/strict-boolean-expressions, typescript/no-confusing-void-expression, typescript/strict-void-return -- Standalone Chromium fixture uses Playwright and SQLite values. */
/* oxlint-disable eslint/max-lines-per-function, eslint/max-statements -- The scenario follows one ordering of the deadline inquiry and the cancellation. */
// F9 R-b 追補 2 直し 3（t383-3 の実サーバの再現）: 別のキットの通常の回を照会したキットで、期限の照会を始めた後に
// 利用者が中止し、中止の POST の応答を待つ間に先の期限の照会が返る。中止はサーバで確定しているが、その応答は
// 失われる。画面は期限の照会の応答で終了に移らず、結果不明の文と再送の導線を保ち、同じ中止（同じ本文と op_id）
// の再送でサーバが保存した応答を確かめて終了に進む（docs/i6-log-repair.md の L73「キットの中止の結果が不明」）。
import { expect } from "@playwright/test";
import { stage, test } from "../e2e-i6/flow.mjs";
import { kitOrigin } from "../e2e-i6/server.mjs";
import {
  CANCEL_UNKNOWN,
  CONFIRM_TARGETS,
  button,
  countCancels,
  incident,
  kitPage,
  status,
} from "./hold-support.mjs";

const OCCUPIED = "別のキットでアカウントの復旧が進行中です。";
const ENDED = "この回は終了しました。";
const CONTROL = "**/v1/sync/log-repair";

test.use({ protocol: "shared" });

test("a deadline inquiry that returns while the cancel POST is pending does not hide the unknown cancellation", async ({
  world,
}) => {
  const { first, second, fixture, close } = await incident(world);
  try {
    await stage("the first kit begins an ordinary round", async () => {
      const starter = await world.kitPage();
      await starter.goto(kitOrigin);
      await starter.getByLabel("復旧キットのファイル").setInputFiles(first);
      await button(starter, "復旧を始める").click();
      await status(starter, CONFIRM_TARGETS);
    });

    const other = await kitPage(world, second);
    await stage("another eligible kit shows the ordinary round", async () => {
      await status(other, "権限ログが最初に読めなくなった位置");
      await button(other, "復旧を始める").click();
      await status(other, OCCUPIED);
    });

    const cancels = countCancels(other);
    // 送った中止の本文（再送が同じ本文と op_id であることを確かめる）。
    const bodies = [];
    other.on("request", (request) => {
      if (request.method() === "POST" && request.postDataJSON()?.action === "cancel")
        bodies.push(request.postData());
    });
    let paused;
    let releaseCancel;
    const cancelHeld = new Promise((resolve) => {
      releaseCancel = resolve;
    });
    let cancelCommitted = false;
    let inquiryDone = false;
    await other.route(CONTROL, async (route) => {
      const body = route.request().postDataJSON();
      if (body?.action === "begin" && body.generation === 0 && paused === undefined) {
        // 期限の照会（最初の世代 0 の照会）を止めておく。
        paused = route;
        return;
      }
      if (body?.action === "cancel" && !cancelCommitted) {
        // サーバでは確定させ、画面への応答は止めてから切る。
        const reached = await route.fetch();
        expect(reached.status()).toBe(200);
        cancelCommitted = true;
        await cancelHeld;
        await route.abort("connectionreset");
        return;
      }
      await route.continue();
    });
    other.on("requestfinished", (request) => {
      if (paused !== undefined && request === paused.request()) inquiryDone = true;
    });

    await stage(
      "the deadline inquiry starts, then the user cancels and the server commits it",
      async () => {
        await other.clock.fastForward("30:00");
        await expect.poll(() => paused !== undefined).toBe(true);
        await button(other, "この復旧を中止する").click();
        await expect.poll(() => cancelCommitted).toBe(true);
        expect(fixture.openGeneration()).toBeUndefined();
      },
    );

    await stage(
      "the earlier deadline inquiry returns while the cancel POST is pending, then the reply is lost",
      async () => {
        await paused.continue();
        await expect.poll(() => inquiryDone).toBe(true);
        // 照会の応答（回が無い）を画面が処理するのを待つ。
        await other.waitForTimeout(1000);
        releaseCancel?.();
        await status(other, CANCEL_UNKNOWN);
        await expect(other.getByText(ENDED)).toHaveCount(0);
        await expect(button(other, "この復旧を中止する")).toBeEnabled();
        expect(cancels()).toBe(1);
      },
    );

    await stage(
      "the same cancellation sent again confirms the saved reply and ends the round",
      async () => {
        await other.unroute(CONTROL);
        await button(other, "この復旧を中止する").click();
        await status(other, ENDED);
        expect(cancels()).toBe(2);
        expect(bodies).toHaveLength(2);
        expect(bodies[1]).toBe(bodies[0]);
      },
    );
  } finally {
    close();
  }
});
