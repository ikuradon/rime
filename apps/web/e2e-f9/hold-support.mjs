/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-member-access, typescript/no-unsafe-call, typescript/no-unsafe-argument, typescript/no-unsafe-return, typescript/strict-boolean-expressions, typescript/no-confusing-void-expression, typescript/strict-void-return -- Standalone Chromium fixture uses Playwright and SQLite values. */
// F9 R-b の L129 の画面試験に共通の手順: X の事故、最初のキット（開始した K）による回の開始と失効、N の公開の中断
// （段階 U）、期限の後も続く保留。保留は L129 の失敗注入（サーバの保存に直接書く。製品のビルドには入らない）で作る。
import { expect } from "@playwright/test";
import { createKit, register } from "../e2e-i6/browser.mjs";
import { stage } from "../e2e-i6/flow.mjs";
import { kitOrigin, webOrigin } from "../e2e-i6/server.mjs";
import { holdFixture, readDeviceSecret, storage, writer } from "./writer.mjs";

export const button = (page, name) => page.getByRole("button", { name, exact: true });
export const status = (page, text) =>
  expect(page.getByRole("status").filter({ hasText: text }).first()).toBeVisible();
export const alert = (page, text) =>
  expect(page.getByRole("alert").filter({ hasText: text }).first()).toBeVisible();

export const IN_PROGRESS =
  "アカウントの復旧が進行中です。失効対象は 1 件です。記録をまだ確認できないため、署名と設定の変更は止めたままです。";
export const OVERDUE = "30 分以上、確定を確認できていません。サーバーの運営者に連絡してください。";
export const CANCELLED =
  "この復旧を中止しました。失効させた端末とキットは戻りません。新しいブラウザはこの復旧では使えません。";
export const RESTART = "このキットでもう一度復旧を始められます。";
/** 中止を送らなかった、または明示に拒否された（L129）。 */
export const CANCEL_REFUSED =
  "今は中止できませんでした。時間をおいてもう一度試すか、サーバーの運営者に連絡してください。";
/** 送った中止の応答を確かめられなかった（L73。受付・終了・拒否を言わない）。 */
export const CANCEL_UNKNOWN =
  "中止の結果をまだ確認できていません。もう一度中止を押すと、同じ中止を送り直して結果を確かめます。";
/** 自分の回の対象の確認と同意の画面（L73）。 */
export const CONFIRM_TARGETS = "一覧の端末とキットを失効させます。";

/** 端末の時計を操作できるキットのページ（30 分は端末自身が測る）。 */
export async function kitPage(world, file) {
  const page = await world.kitPage();
  await page.clock.install();
  await page.goto(kitOrigin);
  await page.getByLabel("復旧キットのファイル").setInputFiles(file);
  return page;
}

/**
 * オーナーと二つのキット（X の前に保存）を用意し、メンバー版の公開の後、試験専用の書き手で X と後続を記録する。
 * 呼び出し側は `close` で片付ける。
 */
// oxlint-disable-next-line eslint/max-lines-per-function -- setup and failed-setup cleanup own the same fixtures
export async function incident(
  world,
  { reservedKits = 0, reserveAfterX = false, writeIncident = writeMarkedIncident } = {},
) {
  const { server } = world;
  const owner = await world.newDevice();
  const first = server.kitPath("first.rime");
  const second = server.kitPath("second.rime");
  await stage("register the owner and save kits before X", async () => {
    await register(owner.page);
    await createKit(owner.page, await world.kitPage(), first);
    await owner.page.goto(`${webOrigin}/devices`);
    await createKit(owner.page, await world.kitPage(), second);
    for (let index = 1; index < reservedKits; index += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- all kits are activated from the same owner window
      await owner.page.goto(`${webOrigin}/devices`);
      // oxlint-disable-next-line eslint/no-await-in-loop -- activate each kit before adding the next
      await createKit(owner.page, await world.kitPage(), server.kitPath(`spare-${index}.rime`));
    }
  });
  const db = storage(server);
  const fixture = holdFixture(server);
  const author = await writer(await readDeviceSecret(owner.page));
  const close = () => {
    author.free();
    db.close();
    fixture.close();
  };
  let account;
  let spares;
  try {
    account = await author.account();
    spares = db
      .devices()
      .filter(({ kit }) => kit !== null)
      .slice(1, reservedKits + 1)
      .map(({ key }) => {
        if (typeof key !== "string") throw new TypeError("expected a kit key");
        return key;
      });
    expect(spares).toHaveLength(reservedKits);
    if (!reserveAfterX) await reserveKits(author, spares);
    await stage("publish the membership with the kits", async () => {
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
      await writeIncident(author, owner.page);
    });
    if (reserveAfterX) await reserveKits(author, spares);
  } catch (error) {
    close();
    throw error;
  }
  return { account, first, second, spares, db, fixture, close };
}

async function writeMarkedIncident(author) {
  await author.appendMarked(Uint8Array.of(0x7b));
  await author.appendMarked(Uint8Array.of(0x7b));
}

async function reserveKits(author, spares) {
  for (const key of spares) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- each kit has its own reservation
    const reply = await author.call("POST", `/v1/devices/${key}/revoke`, {});
    expect(reply.state).toBe("revocation_pending");
  }
}

/** 最初のキットが回を始め、同意の後に失効を確定する（N を開く前）。 */
export async function beginAndRevoke(world, file, page) {
  const used = page ?? (await world.kitPage());
  await stage("the first kit begins and revokes after consent", async () => {
    await used.goto(kitOrigin);
    await used.getByLabel("復旧キットのファイル").setInputFiles(file);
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
  return used;
}

/** N を開き、主 DB の取引の前で公開を中断する（段階 U）。N の窓を返す。 */
export function interruptPublication(used, fixture) {
  fixture.interruptPublication();
  return openUnconfirmed(used, fixture);
}

/** N を開き、公開の結果を確かめられない表示まで進める（公開の失敗の注入は呼び出し側）。N の窓を返す。 */
export function openUnconfirmed(used, fixture) {
  return stage("N cannot confirm the publication", async () => {
    const [popup] = await Promise.all([
      used.context().waitForEvent("page"),
      button(used, "新しいブラウザで続ける").click(),
    ]);
    await status(popup, "復旧の最後の確定を、まだ確認できていません。");
    expect(fixture.pending()).toBe(true);
    return popup;
  });
}

/** 構造的な失敗の再試行で保留にし、回の固定の期限を過ぎても保留が続く状態にする（L129）。 */
export async function holdPastDeadline(fixture) {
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
}

/** ページが送った回の中止（`action: "cancel"`）の数を数える。 */
export function countCancels(page) {
  let count = 0;
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      request.url().endsWith("/v1/sync/log-repair") &&
      request.postDataJSON()?.action === "cancel"
    )
      count += 1;
  });
  return () => count;
}

/** ページの `GET /v1/server`（照会の前の時刻と規則）だけを失敗させる。外すときは戻り値を呼ぶ。 */
export async function failServerTime(page) {
  await page.route("**/v1/server", refuseRoute);
  return () => page.unroute("**/v1/server", refuseRoute);
}

const refuseRoute = (route) => route.abort("connectionfailed");

/**
 * ページの回の中止（`action: "cancel"`）を本物のサーバに届け、応答だけを読めない 200 に差し替える（サーバでは確定する）。
 * 外すときは戻り値を呼ぶ。
 */
export async function breakCancelReply(page) {
  await page.route("**/v1/sync/log-repair", breakCancel);
  return () => page.unroute("**/v1/sync/log-repair", breakCancel);
}

async function breakCancel(route) {
  const body = route.request().postDataJSON();
  if (body?.action !== "cancel") {
    await route.continue();
    return;
  }
  const reached = await route.fetch();
  expect(reached.status()).toBe(200);
  await route.fulfill({ status: 200, contentType: "application/json", body: "{" });
}
