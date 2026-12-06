/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-member-access, typescript/no-unsafe-call, typescript/no-unsafe-argument, typescript/no-unsafe-return, typescript/strict-boolean-expressions, typescript/no-confusing-void-expression, typescript/strict-void-return -- Standalone Chromium fixture uses Playwright and SQLite values. */
/* oxlint-disable eslint/max-lines-per-function, eslint/max-statements -- The scenario follows one takeover attempt from the ordinary display to the held cancellation. */
// F9 R-b 追補 4 直し 1（t391 の P2、レビューの Chromium プローブ）: 別のキットが通常の回を示している間に、その回が
// 期限の前に段階 U の保留になる（照会は通常の占有と同じ形で、期限の前の保留は区別できない）。交代はサーバが 503 で
// 受け付けず、画面は結果不明（L73）。結果不明の画面から送らずに今の回を照会でき、置き換える回（同じ ID と世代）が
// 期限の後も保留で占有していると確かめたら、交代はその回を閉じていないので、保留の表示と保留中の中止（#167・#168）
// に進み、元の画面のまま中止できる。保留は L129 の失敗注入（サーバの保存に直接書く。製品のビルドには入らない）。
import { expect } from "@playwright/test";
import { stage, test } from "../e2e-i6/flow.mjs";
import {
  CANCELLED,
  IN_PROGRESS,
  beginAndRevoke,
  button,
  countCancels,
  incident,
  interruptPublication,
  kitPage,
  status,
} from "./hold-support.mjs";

const TAKEOVER = "この回を中止して、このキットで復旧を始める";
const TAKEOVER_UNKNOWN = "中止と開始の結果をまだ確認できていません。";
const CHECK = "送らずに今の回を確かめる";
const CANCEL = "この復旧を中止する";

const isTakeover = (request) =>
  request.method() === "POST" &&
  request.url().endsWith("/v1/sync/log-repair") &&
  request.postDataJSON()?.replace !== undefined;

test.use({ protocol: "shared" });

test("an unknown takeover of a round held before its deadline leads to the held cancellation on the same screen", async ({
  world,
}) => {
  const { first, second, fixture, close } = await incident(world);
  try {
    const starter = await beginAndRevoke(world, first);
    const other = await kitPage(world, second);
    await stage("another eligible kit shows the ordinary round with the takeover", async () => {
      await status(other, "権限ログが最初に読めなくなった位置");
      await button(other, "復旧を始める").click();
      await expect(button(other, TAKEOVER)).toBeEnabled();
    });

    await stage("the round is held before its deadline (L129 stage U)", async () => {
      const popup = await interruptPublication(starter, fixture);
      fixture.breakRetries();
      await expect.poll(() => fixture.held(), { timeout: 60_000 }).toBe(true);
      fixture.restoreRound();
      await popup.close();
    });

    const takeovers = [];
    other.on("request", (request) => {
      if (isTakeover(request)) takeovers.push(request.postData());
    });
    const cancels = countCancels(other);
    await stage("the takeover is answered 503 and its result stays unknown", async () => {
      const [reply] = await Promise.all([
        other.waitForResponse((response) => isTakeover(response.request())),
        button(other, TAKEOVER).click(),
      ]);
      expect(reply.status()).toBe(503);
      await status(other, TAKEOVER_UNKNOWN);
      await expect(button(other, CANCEL)).toHaveCount(0);
      await expect(button(other, CHECK)).toBeEnabled();
      expect(fixture.openGeneration()).toBe(1);
    });

    await stage(
      "after the deadline a check without resending finds the same round held and offers the held cancel",
      async () => {
        fixture.expireRound();
        await button(other, CHECK).click();
        await status(other, IN_PROGRESS);
        await expect(other.getByText(TAKEOVER_UNKNOWN)).toHaveCount(0);
        await expect(button(other, TAKEOVER)).toHaveCount(0);
        await expect(button(other, CANCEL)).toBeEnabled();
        expect(takeovers).toHaveLength(1);
        expect(cancels()).toBe(0);
      },
    );

    await stage("the held round is cancelled from the same screen", async () => {
      await button(other, CANCEL).click();
      await status(other, CANCELLED);
      await expect.poll(() => fixture.cancelled()).toBe(true);
      expect(cancels()).toBe(1);
      expect(takeovers).toHaveLength(1);
    });
  } finally {
    close();
  }
});
