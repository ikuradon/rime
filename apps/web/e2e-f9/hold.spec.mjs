/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-member-access, typescript/no-unsafe-call, typescript/no-unsafe-argument, typescript/no-unsafe-return, typescript/strict-boolean-expressions, typescript/no-confusing-void-expression, typescript/strict-void-return -- Standalone Chromium fixture uses Playwright and SQLite values. */
/* oxlint-disable eslint/max-lines-per-function, eslint/max-statements -- The scenario follows the product workflow from the incident to the held publication and its cancellation. */
// F9 R-b 追補（t377 の (1)）: 段階 U の保留中（L129）に、回の前に診断していない T の外の適格なキットが、製品の画面で
// 回を知り、端末自身が測った 30 分で L129 の文を出し、保留中の中止（L129-2）を行う。ログの読取りが 503 の間に開いた
// キットは件数だけを示し、30 分後に中止の導線を出す。受付と拒否の文は L129 の行のとおり（docs/i6-log-repair.md）。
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
const REFUSED =
  "今は中止できませんでした。時間をおいてもう一度試すか、サーバーの運営者に連絡してください。";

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
        await expect(button(early, "この復旧を中止する")).toHaveCount(0);
        await expect(early.getByText(OVERDUE)).toHaveCount(0);
        await expect(early.getByRole("heading", { name: "権限ログの復旧" })).toBeVisible();
      },
    );

    await stage("structural retry failures hold the publication (L129)", async () => {
      fixture.breakRetries();
      await expect.poll(() => fixture.held(), { timeout: 60_000 }).toBe(true);
      fixture.restoreRound();
    });

    let fresh;
    await stage(
      "an eligible kit never diagnosed before reads the chain during the hold and finds the round",
      async () => {
        fresh = await kitPage(world, second);
        await status(fresh, "権限ログが最初に読めなくなった位置");
        await button(fresh, "復旧を始める").click();
        await status(
          fresh,
          "別のキットでアカウントの復旧が進行中です。失効対象は端末とキットを合わせて 1 件です。",
        );
        await expect(fresh.getByText(OVERDUE)).toHaveCount(0);
      },
    );

    await stage(
      "30 minutes on the kit's own clock: the L129 text, and the cancellation stays offered",
      async () => {
        await fresh.clock.fastForward("30:00");
        await status(fresh, IN_PROGRESS);
        await alert(fresh, OVERDUE);
        await expect(button(fresh, "この復旧を中止する")).toBeEnabled();
        await early.clock.fastForward("30:00");
        await alert(early, OVERDUE);
        await expect(button(early, "この復旧を中止する")).toBeEnabled();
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

    await stage("the kit that only saw the count is refused without a reason", async () => {
      await button(early, "この復旧を中止する").click();
      await alert(early, REFUSED);
      await expect(early.getByText(CANCELLED)).toHaveCount(0);
    });

    await stage("the cancelling kit begins its own round from a new generation", async () => {
      await button(fresh, "このキットで復旧を始める").click();
      await status(fresh, "一覧の端末とキットを失効させます。");
    });
  } finally {
    author.free();
    db.close();
    fixture.close();
  }
});
