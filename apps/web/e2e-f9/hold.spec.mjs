/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-member-access, typescript/no-unsafe-call, typescript/no-unsafe-argument, typescript/no-unsafe-return, typescript/strict-boolean-expressions, typescript/no-confusing-void-expression, typescript/strict-void-return -- Standalone Chromium fixture uses Playwright and SQLite values. */
/* oxlint-disable eslint/max-lines-per-function, eslint/max-statements -- The scenario follows the product workflow from the incident to the held publication and its cancellation. */
// F9 R-b 追補（t377 の (1)、直し 1）: 段階 U の保留中（L129）に、回の前に診断していない T の外の適格なキットが、
// 製品の画面で保留の回を知り、端末自身が測った 30 分で L129 の文を出し、保留中の中止（L129-2）を行う。ログの読取りが
// 503 の間に開いたキットは件数だけを示し、30 分後に中止の導線を出す。導線は認証済みの照会で保留の回を示してから、
// その回に結んで中止する。保留の回が中止され、同じ head で通常の回が始まった後に古い画面で確定しても、通常の回は
// 中止しない（t378 の高）。受付の文は L129 の行のとおり（docs/i6-log-repair.md）。
// 保留は L129 の失敗注入（試験 3・7 と同じ注入をサーバの保存に直接書く。製品のビルドには入らない）で作る。
import { expect } from "@playwright/test";
import { createKit, register } from "../e2e-i6/browser.mjs";
import { stage, test } from "../e2e-i6/flow.mjs";
import { kitOrigin, webOrigin } from "../e2e-i6/server.mjs";
import { holdFixture, readDeviceSecret, storage, writer } from "./writer.mjs";

const button = (page, name) => page.getByRole("button", { name, exact: true });
const status = (page, text) =>
  expect(page.getByRole("status").filter({ hasText: text }).first()).toBeVisible();
const alert = (page, text) =>
  expect(page.getByRole("alert").filter({ hasText: text }).first()).toBeVisible();

const IN_PROGRESS =
  "アカウントの復旧が進行中です。失効対象は 1 件です。記録をまだ確認できないため、署名と設定の変更は止めたままです。";
const OVERDUE = "30 分以上、確定を確認できていません。サーバーの運営者に連絡してください。";
const CANCELLED =
  "この復旧を中止しました。失効させた端末とキットは戻りません。新しいブラウザはこの復旧では使えません。";
const RESTART = "このキットでもう一度復旧を始められます。";

/** 端末の時計を操作できるキットのページ（30 分は端末自身が測る）。 */
async function kitPage(world, file) {
  const page = await world.kitPage();
  await page.clock.install();
  await page.goto(kitOrigin);
  await page.getByLabel("復旧キットのファイル").setInputFiles(file);
  return page;
}

test.use({ protocol: "shared" });

test("a kit opened for the first time during a held repair publication measures 30 minutes and cancels it", async ({
  world,
}) => {
  const { server } = world;
  const owner = await world.newDevice();
  const first = server.kitPath("first.rime");
  const second = server.kitPath("second.rime");
  await stage("register the owner and save two kits before X", async () => {
    await register(owner.page);
    await createKit(owner.page, await world.kitPage(), first);
    await owner.page.goto(`${webOrigin}/devices`);
    await createKit(owner.page, await world.kitPage(), second);
  });
  const db = storage(server);
  const fixture = holdFixture(server);
  const author = await writer(await readDeviceSecret(owner.page));
  try {
    const account = await author.account();
    await stage("publish the membership with both kits", async () => {
      await expect
        .poll(
          async () => {
            await owner.page.goto(`${webOrigin}/devices`);
            return db.published(account);
          },
          { timeout: 90_000, intervals: [2_000] },
        )
        .toBe(true);
    });
    await stage("a test-only writer records X and a later entry", async () => {
      await author.appendMarked(Uint8Array.of(0x7b));
      await author.appendMarked(Uint8Array.of(0x7b));
    });

    const used = await world.kitPage();
    await stage("the first kit begins, revokes after consent and opens N", async () => {
      await used.goto(kitOrigin);
      await used.getByLabel("復旧キットのファイル").setInputFiles(first);
      await button(used, "復旧を始める").click();
      await used
        .getByLabel("判定の見落としや不具合で、自分の端末も一覧に含まれることがあります。")
        .check();
      await used
        .getByLabel("確定した失効は戻せません。失効させた端末は、後で登録し直せます。")
        .check();
      await button(used, "一覧の端末とキットを失効させる").click();
      await status(used, "一覧の失効を確認しました。");
    });

    await stage("N's publication is interrupted before the main commit (stage U)", async () => {
      fixture.interruptPublication();
      const [popup] = await Promise.all([
        used.context().waitForEvent("page"),
        button(used, "新しいブラウザで続ける").click(),
      ]);
      await status(popup, "復旧の最後の確定を、まだ確認できていません。");
      expect(fixture.pending()).toBe(true);
    });

    let early;
    await stage(
      "a kit opened while the log read is 503 shows the count and no cancellation yet",
      async () => {
        early = await kitPage(world, second);
        await status(early, IN_PROGRESS);
        await expect(button(early, "もう一度確認する")).toBeVisible();
        await expect(button(early, "中止できる回を確かめる")).toHaveCount(0);
        await expect(button(early, "この復旧を中止する")).toHaveCount(0);
        await expect(early.getByText(OVERDUE)).toHaveCount(0);
        await expect(early.getByRole("heading", { name: "権限ログの復旧" })).toBeVisible();
      },
    );

    await stage(
      "structural retry failures hold the publication past its fixed deadline (L129)",
      async () => {
        fixture.breakRetries();
        await expect.poll(() => fixture.held(), { timeout: 60_000 }).toBe(true);
        fixture.restoreRound();
        // 期限の後も保留が続く（実時間の 30 分の代わりに、サーバの回の期限を過去に移す）。
        fixture.expireRound();
      },
    );

    let fresh;
    await stage(
      "an eligible kit never diagnosed before reads the chain during the hold and finds the held round",
      async () => {
        fresh = await kitPage(world, second);
        await status(fresh, "権限ログが最初に読めなくなった位置");
        await button(fresh, "復旧を始める").click();
        // サーバが期限の後も示した回（段階 U の保留）。残り時間でなく L129 の文。
        await status(fresh, IN_PROGRESS);
        await expect(button(fresh, "この復旧を中止する")).toBeEnabled();
        // 30 分は、この端末が保留を初めて観測した時刻から測る。
        await expect(fresh.getByText(OVERDUE)).toHaveCount(0);
      },
    );

    await stage("30 minutes on each kit's own clock bring the L129 text", async () => {
      await fresh.clock.fastForward("30:00");
      await alert(fresh, OVERDUE);
      await early.clock.fastForward("30:00");
      await alert(early, OVERDUE);
      await expect(button(early, "この復旧を中止する")).toHaveCount(0);
    });

    await stage(
      "the count-only kit first confirms the held round through an authenticated inquiry",
      async () => {
        await button(early, "中止できる回を確かめる").click();
        await expect(early.getByText("中止する回: 第 1 世代")).toBeVisible();
        await expect(button(early, "この復旧を中止する")).toBeEnabled();
        // まだ送っていない。
        expect(fixture.openGeneration()).toBe(1);
      },
    );

    await stage("the fresh kit cancels the held round and may begin again", async () => {
      await button(fresh, "この復旧を中止する").click();
      await status(fresh, CANCELLED);
      await expect(fresh.getByText(RESTART)).toBeVisible();
      await expect.poll(() => fixture.cancelled()).toBe(true);
      // N は回の中止で失効し、旧い資格で戻らない。
      expect(
        db
          .devices()
          .filter(({ name }) => name === "Recovered browser")
          .map(({ state }) => state),
      ).toEqual(["revoked"]);
    });

    await stage("the cancelling kit begins an ordinary round of a new generation", async () => {
      await button(fresh, "このキットで復旧を始める").click();
      await status(fresh, "一覧の端末とキットを失効させます。");
      expect(fixture.openGeneration()).toBe(2);
    });

    await stage(
      "review: the stale confirmation on the count-only kit does not cancel the new ordinary round",
      async () => {
        await button(early, "この復旧を中止する").click();
        // 送る直前の照会で、示した回（第 1 世代の保留）でない通常の回が返った。送らずに通常の照合に戻る。
        await status(early, "権限ログが最初に読めなくなった位置");
        await expect(early.getByText(CANCELLED)).toHaveCount(0);
        expect(fixture.openGeneration()).toBe(2);
        await status(fresh, "一覧の端末とキットを失効させます。");
      },
    );
  } finally {
    author.free();
    db.close();
    fixture.close();
  }
});
