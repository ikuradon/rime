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
      "the same takeover sent again confirms the saved reply and shows the new round",
      async () => {
        await other.unroute(CONTROL, breakTakeover);
        await button(other, TAKEOVER).click();
        await status(other, TAKEN_OVER);
        await status(other, CONFIRM_TARGETS);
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

    const refusals = [];
    starter.on("response", (response) => {
      if (isControl(response.request())) refusals.push(response.status());
    });
    await stage(
      "the replaced kit's open screen cannot cancel or confirm the new round",
      async () => {
        await button(starter, "中止する").click();
        await alert(starter, CANCEL_REFUSED);
        await starter
          .getByLabel("判定の見落としや不具合で、自分の端末も一覧に含まれることがあります。")
          .check();
        await starter
          .getByLabel("確定した失効は戻せません。失効させた端末は、後で登録し直せます。")
          .check();
        await button(starter, "一覧の端末とキットを失効させる").click();
        await expect(starter.getByRole("alert").first()).toBeVisible();
        await expect(starter.getByText("一覧の失効を確認しました。")).toHaveCount(0);
        // サーバは旧い占有者の照会と確定を拒否した（旧い占有者の鍵は引継ぎ先の記録にある）。
        expect(refusals.length).toBeGreaterThanOrEqual(2);
        expect(refusals.every((code) => code === 403)).toBe(true);
        expect(fixture.openGeneration()).toBe(2);
        expect(db.devices().find(({ key }) => key === author)?.state).toBe("active");
      },
    );

    await stage("the replaced kit reopened cannot take the round back either", async () => {
      const before = refusals.length;
      const reopened = await kitPage(world, first);
      reopened.on("response", (response) => {
        if (isControl(response.request())) refusals.push(response.status());
      });
      await status(reopened, "権限ログが最初に読めなくなった位置");
      await button(reopened, "復旧を始める").click();
      await expect(reopened.getByRole("alert").first()).toBeVisible();
      await expect(reopened.getByText(OCCUPIED)).toHaveCount(0);
      await expect(button(reopened, TAKEOVER)).toHaveCount(0);
      await expect(reopened.getByText(CONFIRM_TARGETS)).toHaveCount(0);
      expect(refusals.length).toBeGreaterThan(before);
      expect(refusals.slice(before).every((code) => code === 403)).toBe(true);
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
