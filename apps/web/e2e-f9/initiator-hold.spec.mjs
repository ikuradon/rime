/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-member-access, typescript/no-unsafe-call, typescript/no-unsafe-argument, typescript/no-unsafe-return, typescript/strict-boolean-expressions, typescript/no-confusing-void-expression, typescript/strict-void-return -- Standalone Chromium fixture uses Playwright and SQLite values. */
/* oxlint-disable eslint/max-lines-per-function, eslint/max-statements -- The scenario follows the product workflow from the incident to the held publication and its cancellation. */
// F9 R-b 追補 2（t382。t374 の結合試験の担当の再現）: 回を開始したキット K を段階 U の保留中（L129）に別の
// コンテキストで開き直すと、別の適格なキットと同じ根拠（照会の前の server_time とその後の照会）で保留と判断し、
// 対象の同意の画面でなく L129 の保留の表示（端末自身が測る 30 分を含む）と中止の導線に進む。K の中止の応答では
// 専用の受付の文と、資格を照合した再開の案内を出す（docs/i6-log-repair.md「中止あり（L129-2）」と L73 の表）。
// 保留でない通常の回を開き直した開始者 K は、今までどおり対象の確認と同意の画面に進む。
// 開いたままの開始者 K のタブ（失効の後の画面）で保留中に中止しても、送る前に同じ根拠で保留を確かめ、受付の文と
// 再開の案内に進む。t383（直し 1）: 照会の前の時刻だけが失敗した中止は送らず、中止の応答が読めなければ結果不明と
// して同じ中止の再送で確かめ、中止は送る直前の照会が返した本文で送る。
import { expect } from "@playwright/test";
import { stage, test } from "../e2e-i6/flow.mjs";
import {
  CANCEL_REFUSED,
  CANCEL_UNKNOWN,
  CANCELLED,
  CONFIRM_TARGETS,
  IN_PROGRESS,
  OVERDUE,
  RESTART,
  alert,
  beginAndRevoke,
  breakCancelReply,
  button,
  countCancels,
  failServerTime,
  holdPastDeadline,
  incident,
  interruptPublication,
  kitPage,
  status,
} from "./hold-support.mjs";

test.use({ protocol: "shared" });

test("the initiating kit reopened during its held round shows the L129 hold and cancels it", async ({
  world,
}) => {
  const { first, second, db, fixture, close } = await incident(world);
  try {
    const used = await beginAndRevoke(world, first);

    await stage(
      "the initiating kit reopened during its ordinary round keeps the consent screen",
      async () => {
        const again = await kitPage(world, first);
        await status(again, "権限ログが最初に読めなくなった位置");
        await button(again, "復旧を始める").click();
        await status(again, CONFIRM_TARGETS);
        await expect(again.getByText(/^残り \d+ 分 \d{2} 秒（延長はできません）$/u)).toBeVisible();
        await expect(again.getByText(IN_PROGRESS)).toHaveCount(0);
        await expect(button(again, "中止する")).toBeEnabled();
        await expect(button(again, "この復旧を中止する")).toHaveCount(0);
        await again.close();
      },
    );

    await interruptPublication(used, fixture);
    await holdPastDeadline(fixture);

    let other;
    await stage("another eligible kit shows the held round", async () => {
      other = await kitPage(world, second);
      await status(other, "権限ログが最初に読めなくなった位置");
      await button(other, "復旧を始める").click();
      await status(other, IN_PROGRESS);
      await expect(button(other, "この復旧を中止する")).toBeEnabled();
    });

    let reopened;
    await stage(
      "the initiating kit reopened in another context recognizes its own held round",
      async () => {
        reopened = await kitPage(world, first);
        await status(reopened, "権限ログが最初に読めなくなった位置");
        await button(reopened, "復旧を始める").click();
        // サーバが期限の後も示した自分の回（段階 U の保留）。同意の画面と残り時間でなく L129 の文。
        await status(reopened, IN_PROGRESS);
        await expect(reopened.getByText(/^残り /u)).toHaveCount(0);
        await expect(reopened.getByText(CONFIRM_TARGETS)).toHaveCount(0);
        await expect(button(reopened, "一覧の端末とキットを失効させる")).toHaveCount(0);
        await expect(button(reopened, "この復旧を中止する")).toBeEnabled();
        // 30 分は、この端末が保留を初めて観測した時刻から測る。
        await expect(reopened.getByText(OVERDUE)).toHaveCount(0);
        await reopened.clock.fastForward("30:00");
        await alert(reopened, OVERDUE);
      },
    );

    await stage("the initiating kit cancels the held round and sees the L129 receipt", async () => {
      // t383-3: 表示の後にサーバの回の本文（期限）が変わっても、送る直前の照会が返した本文で中止する。
      fixture.expireRound(120);
      await button(reopened, "この復旧を中止する").click();
      await status(reopened, CANCELLED);
      await expect(reopened.getByText(RESTART)).toBeVisible();
      await expect.poll(() => fixture.cancelled()).toBe(true);
      // N は回の中止で失効し、旧い資格で戻らない。
      expect(
        db
          .devices()
          .filter(({ name }) => name === "Recovered browser")
          .map(({ state }) => state),
      ).toEqual(["revoked"]);
    });

    await stage("the initiating kit begins an ordinary round of a new generation", async () => {
      await button(reopened, "このキットで復旧を始める").click();
      await status(reopened, CONFIRM_TARGETS);
      expect(fixture.openGeneration()).toBe(2);
    });
  } finally {
    close();
  }
});

test("the initiating kit's open tab confirms its held round before cancelling and shows the L129 receipt", async ({
  world,
}) => {
  const { first, db, fixture, close } = await incident(world);
  try {
    const used = await beginAndRevoke(world, first);
    const browser = await interruptPublication(used, fixture);
    await holdPastDeadline(fixture);

    await stage(
      "the open tab of the initiating kit cancels during the hold and sees the L129 receipt",
      async () => {
        // キットは N の公開の結果を待っている（中止は押せない）。利用者が N の窓を閉じると、キットのタブは失効の後の
        // 画面に戻る（開き直さない）。
        await expect(button(used, "中止する")).toBeDisabled();
        await browser.close();
        await status(used, "一覧の失効を確認しました。");
        await expect(button(used, "中止する")).toBeEnabled();

        // t383-1: 照会の前の時刻（/v1/server）だけが失敗すると、保留を確かめられない。中止は送らず、受付も終了も言わない。
        const cancels = countCancels(used);
        const restoreTime = await failServerTime(used);
        await button(used, "中止する").click();
        // 操作の結果（何かの知らせ）が出るまで待ってから、送った中止を数える。
        await expect(used.getByRole("alert").first()).toBeVisible();
        expect(cancels()).toBe(0);
        await alert(used, CANCEL_REFUSED);
        await expect(used.getByText(CANCELLED)).toHaveCount(0);
        await expect(used.getByText("この回は終了しました。")).toHaveCount(0);
        expect(fixture.held()).toBe(true);
        expect(fixture.openGeneration()).toBe(1);
        await restoreTime();

        // t383-4: 中止がサーバで確定しても応答が読めなければ、結果不明として受付・拒否・終了を言わない。
        const restoreReply = await breakCancelReply(used);
        await button(used, "中止する").click();
        await status(used, CANCEL_UNKNOWN);
        expect(cancels()).toBe(1);
        expect(fixture.cancelled()).toBe(true);
        await expect(used.getByText(CANCELLED)).toHaveCount(0);
        await expect(used.getByText(CANCEL_REFUSED)).toHaveCount(0);
        await expect(used.getByText("この回は終了しました。")).toHaveCount(0);
        await restoreReply();

        // 同じ中止（同じ本文と op_id）の再送で、サーバが保存した応答を確かめて受付に進む。
        await button(used, "中止する").click();
        await status(used, CANCELLED);
        expect(cancels()).toBe(2);
        await expect(used.getByText(RESTART)).toBeVisible();
        await expect(used.getByText("この回は終了しました。")).toHaveCount(0);
        await expect.poll(() => fixture.cancelled()).toBe(true);
        expect(
          db
            .devices()
            .filter(({ name }) => name === "Recovered browser")
            .map(({ state }) => state),
        ).toEqual(["revoked"]);
      },
    );

    await stage("the open tab begins an ordinary round of a new generation", async () => {
      await button(used, "このキットで復旧を始める").click();
      await status(used, CONFIRM_TARGETS);
      expect(fixture.openGeneration()).toBe(2);
    });
  } finally {
    close();
  }
});
