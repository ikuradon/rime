/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-member-access, typescript/no-unsafe-call, typescript/no-unsafe-argument, typescript/no-unsafe-return, typescript/strict-boolean-expressions, typescript/no-confusing-void-expression, typescript/strict-void-return -- Standalone Chromium fixture uses Playwright and SQLite values. */
/* oxlint-disable eslint/max-lines-per-function, eslint/max-statements -- The scenario follows one takeover from the occupied screen to the replaced kit's attempts. */
// F9 R-b 追補 4（t389、t374 の F3）: 回の前に診断していない別の適格なキットが、占有中の回の画面から、旧い回の中止と
// 新しい回の開始を一つの要求（原子的な交代）で確定する（docs/i6-log-repair.md「別の根拠による中止・交代」）。交代の
// 応答を失っても、同じ本文と op_id の再送でサーバが保存した応答を確かめる（L73）。旧い占有者の画面は、開いたまま
// でも開き直しても、サーバの照合（引継ぎ先の記録に残る旧い占有者の鍵）で回を取り返せない。
import { expect } from "@playwright/test";
import { stage, test } from "../e2e-i6/flow.mjs";
import { kitOrigin } from "../e2e-i6/server.mjs";
import {
  CANCEL_REFUSED,
  CONFIRM_TARGETS,
  IN_PROGRESS,
  alert,
  button,
  countCancels,
  incident,
  kitPage,
  status,
} from "./hold-support.mjs";

const OCCUPIED =
  "別のキットでアカウントの復旧が進行中です。失効対象は端末とキットを合わせて 1 件です。";
const TAKEOVER = "この回を中止して、このキットで復旧を始める";
const TAKEN_OVER = "前の回を中止して、このキットで復旧を始めました。";
const TAKEOVER_UNKNOWN =
  "中止と開始の結果をまだ確認できていません。もう一度押すと、同じ要求を送り直して結果を確かめます。";
const CONTROL = "**/v1/sync/log-repair";
const DEVICES = "**/v1/devices";
const TAKEN_OVER_UNCONFIRMED = "このキットの回の状態をまだ確認できていません。";

const isControl = (request) =>
  request.method() === "POST" && request.url().endsWith("/v1/sync/log-repair");

/** 交代の要求（`replace` つきの begin）を本物のサーバに届け、応答だけを読めない 200 に差し替える。 */
async function breakTakeover(route) {
  if (route.request().postDataJSON()?.replace === undefined) {
    await route.continue();
    return;
  }
  const reached = await route.fetch();
  expect(reached.status()).toBe(200);
  await route.fulfill({ status: 200, contentType: "application/json", body: "{" });
}

test.use({ protocol: "shared" });

test("another eligible kit replaces the occupied round in one request and the replaced kit cannot take it back", async ({
  world,
}) => {
  const { first, second, db, fixture, close } = await incident(world);
  try {
    const starter = await world.kitPage();
    await stage("the first kit begins an ordinary round", async () => {
      await starter.goto(kitOrigin);
      await starter.getByLabel("復旧キットのファイル").setInputFiles(first);
      await button(starter, "復旧を始める").click();
      await status(starter, CONFIRM_TARGETS);
      expect(fixture.openGeneration()).toBe(1);
    });
    const author = db.devices().find(({ kit }) => kit === null)?.key;
    expect(author).toBeDefined();

    // 回の前に開いていない、T の外の適格なキット（L138 で回の占有中も公開鎖を読んで診断する）。
    const other = await kitPage(world, second);
    await stage("another eligible kit never diagnosed before is offered the takeover", async () => {
      await status(other, "権限ログが最初に読めなくなった位置");
      await button(other, "復旧を始める").click();
      await status(other, OCCUPIED);
      await expect(button(other, TAKEOVER)).toBeEnabled();
      await expect(button(other, "この復旧を中止する")).toBeEnabled();
    });

    const cancels = countCancels(other);
    const takeovers = [];
    other.on("request", (request) => {
      if (isControl(request) && request.postDataJSON()?.replace !== undefined)
        takeovers.push(request.postData());
    });

    await stage("the server commits the takeover but its reply is lost", async () => {
      await other.route(CONTROL, breakTakeover);
      await button(other, TAKEOVER).click();
      await status(other, TAKEOVER_UNKNOWN);
      await expect(other.getByText(TAKEN_OVER)).toHaveCount(0);
      await expect(other.getByText(CONFIRM_TARGETS)).toHaveCount(0);
      // 結果が分かるまで、中止を別に出さない（同じ交代の再送だけ）。
      await expect(button(other, "この復旧を中止する")).toHaveCount(0);
      expect(fixture.openGeneration()).toBe(2);
      expect(takeovers).toHaveLength(1);
      expect(cancels()).toBe(0);
    });

    await stage(
      "the same takeover sent again confirms the saved reply; a failed list read shows neither the old round nor a cancel (t391 P2-2)",
      async () => {
        await other.unroute(CONTROL, breakTakeover);
        // 確定の後の最初の一覧の読取りだけを失敗させる。
        let listFailed = false;
        const failList = async (route) => {
          if (route.request().method() !== "GET" || listFailed) {
            await route.continue();
            return;
          }
          listFailed = true;
          await route.abort("connectionreset");
        };
        await other.route(DEVICES, failList);
        await button(other, TAKEOVER).click();
        await status(other, TAKEN_OVER);
        await status(other, TAKEN_OVER_UNCONFIRMED);
        const retry = button(other, "このキットの回を確かめる");
        await expect(retry).toBeEnabled();
        expect(listFailed).toBe(true);
        await expect(other.getByText(OCCUPIED)).toHaveCount(0);
        await expect(button(other, "この復旧を中止する")).toHaveCount(0);
        await expect(button(other, TAKEOVER)).toHaveCount(0);
        await expect(other.getByText(CONFIRM_TARGETS)).toHaveCount(0);
        await other.unroute(DEVICES, failList);
        await retry.click();
        await status(other, CONFIRM_TARGETS);
        await status(other, TAKEN_OVER);
        expect(takeovers).toHaveLength(2);
        expect(takeovers[1]).toBe(takeovers[0]);
        const body = JSON.parse(takeovers[0]);
        expect(body.action).toBe("begin");
        expect(body.generation).toBe(2);
        expect(body.replace.generation).toBe(1);
        // 中止を別の要求で送っていない（一つの要求の交代）。
        expect(cancels()).toBe(0);
        expect(fixture.openGeneration()).toBe(2);
      },
    );

    /** 押した操作が送った制御の要求（POST /v1/sync/log-repair）の応答を待つ。 */
    const controlReply = async (page, press) => {
      const [reply] = await Promise.all([
        page.waitForResponse((response) => isControl(response.request())),
        press(),
      ]);
      return reply.status();
    };

    await stage(
      "the replaced kit's open screen cannot cancel or confirm the new round",
      async () => {
        // 中止の前の照会を、サーバは旧い占有者の鍵として拒否する（引継ぎ先の記録）。中止は送らない。
        const starterCancels = countCancels(starter);
        expect(await controlReply(starter, () => button(starter, "中止する").click())).toBe(403);
        await alert(starter, CANCEL_REFUSED);
        expect(starterCancels()).toBe(0);
        await starter
          .getByLabel("判定の見落としや不具合で、自分の端末も一覧に含まれることがあります。")
          .check();
        await starter
          .getByLabel("確定した失効は戻せません。失効させた端末は、後で登録し直せます。")
          .check();
        // 前の回の失効の確定も、その前の照会でサーバが拒否する。
        expect(
          await controlReply(starter, () =>
            button(starter, "一覧の端末とキットを失効させる").click(),
          ),
        ).toBe(403);
        await expect(button(starter, "一覧の端末とキットを失効させる")).toBeEnabled();
        await expect(starter.getByText("一覧の失効を確認しました。")).toHaveCount(0);
        expect(fixture.openGeneration()).toBe(2);
        expect(db.devices().find(({ key }) => key === author)?.state).toBe("active");
      },
    );

    await stage("the replaced kit reopened cannot take the round back either", async () => {
      // 開き直した旧い占有者は、もう適格なキットでないので回の占有中に公開鎖を読めない（L138）。一覧の件数だけを
      // 示し、照会・中止・交代の導線を出さない。
      const reopened = await kitPage(world, first);
      await status(reopened, IN_PROGRESS);
      await expect(button(reopened, "もう一度確認する")).toBeVisible();
      await expect(button(reopened, "復旧を始める")).toHaveCount(0);
      await expect(button(reopened, "この復旧を中止する")).toHaveCount(0);
      await expect(button(reopened, "中止できる回を確かめる")).toHaveCount(0);
      await expect(button(reopened, TAKEOVER)).toHaveCount(0);
      await button(reopened, "もう一度確認する").click();
      await status(reopened, IN_PROGRESS);
      await expect(button(reopened, TAKEOVER)).toHaveCount(0);
      expect(fixture.openGeneration()).toBe(2);
    });

    await stage("the new occupant confirms the targets after consent in its round", async () => {
      await other
        .getByLabel("判定の見落としや不具合で、自分の端末も一覧に含まれることがあります。")
        .check();
      await other
        .getByLabel("確定した失効は戻せません。失効させた端末は、後で登録し直せます。")
        .check();
      await button(other, "一覧の端末とキットを失効させる").click();
      await status(other, "一覧の失効を確認しました。復旧の完了はまだ確認できていません。");
      await expect
        .poll(() => db.devices().find(({ key }) => key === author)?.state)
        .toBe("revoked");
      expect(fixture.openGeneration()).toBe(2);
    });
  } finally {
    close();
  }
});
