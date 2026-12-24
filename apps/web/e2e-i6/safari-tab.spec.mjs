/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-member-access, typescript/no-unsafe-call, typescript/no-unsafe-argument, typescript/no-unsafe-return, typescript/strict-boolean-expressions, typescript/no-confusing-void-expression, typescript/strict-void-return -- Standalone Chromium fixture uses Playwright/CDP and SQLite values. */
// t460, t513: an iPhone with only a kit file recovers into a Safari tab (N, no Push), revokes the lost phone in the
// steps after the recovery, checks 「端末」, makes the replacement kit, adds the home-screen app (H) by invite paste, signs through H and revokes N from H.
// The tab is emulated in Chromium (iPhone UA, no Push API or Notification, standalone false). iOS storage
// separation, ITP, the iOS opener and saving to Files are checked on the device only.
import { setTimeout as delay } from "node:timers/promises";
import { expect } from "@playwright/test";
import { requestSignature, stage, test, verifySignature } from "./flow.mjs";
import { kitOrigin, webOrigin } from "./server.mjs";
import { button, createKit, register, replaceKit } from "./browser.mjs";
import { holdPublication } from "./device-list.mjs";

const INSTALL_TITLE = "ホーム画面に追加してから開いてください";
const TAB_NOTICE =
  "この Safari のタブでは、署名と通知は使えません。残りの手順は「復旧の続き」で一つずつ進められます。";
const RECOVERED = "復旧したブラウザ";
const HOME = "Home screen app";

async function expectTabDevices(page) {
  await expect(page.getByRole("heading", { name: "端末", level: 1 })).toBeVisible();
  await expect(page.getByText(TAB_NOTICE, { exact: true })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "メインメニュー" })).toHaveCount(0);
  await expect(page.getByText(/^承認待ち/u)).toHaveCount(0);
}

const CONTINUE = "復旧の続きを開く";
const LOST = "失くした端末はどれですか？";
const REMINDER = "失くした端末がないか、まだ確かめていません";
const MAKE_KIT = "新しい復旧キットを作ってください";
const ADD_HOME = "ホーム画面の Rime を追加してください";
const REVOKE_TAB = "このタブの端末を失効させてください";
const KEEP_TAB = "このタブを開いたままにしてください";
const heading = (page, name) => page.getByRole("heading", { name, exact: true });

// Same steps as the shared `recover`, but the completion page stays open: it goes on with the steps.
async function recoverIntoSteps({ context, page }, kitFile) {
  await page.goto(kitOrigin);
  const input = page.getByLabel("復旧キットのファイル");
  await input.setInputFiles(kitFile);
  // The page says which file it took, right under the field and away from the browser's own bars.
  const accepted = page.getByRole("status").filter({ hasText: "キットを確認しました。" });
  await expect(accepted).toBeVisible();
  await expect(page.getByText("選んだファイル: original.rime", { exact: true })).toBeVisible();
  expect(await input.evaluate((field) => field.files.length), "The field keeps the file").toBe(1);
  const [field, result] = await Promise.all([input.boundingBox(), accepted.boundingBox()]);
  expect(result.y - (field.y + field.height), "The result is next to the field").toBeLessThan(120);
  expect(result.y + result.height, "The result is above the bottom bar").toBeLessThan(844 - 120);
  const [popup] = await Promise.all([
    context.waitForEvent("page"),
    button(page, "復旧を開始").click(),
  ]);
  await expect(
    page.getByRole("status").filter({ hasText: "WebApp の新しい端末を復旧しました。" }),
  ).toBeVisible();
  await expect(popup.getByText("このブラウザを復旧しました。", { exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Rime で復旧の続きを開く" })).toHaveAttribute(
    "href",
    `${webOrigin}/recover`,
  );
  return popup;
}

// The lost phone holds an approval that is open on its screen. The recovered tab revokes the phone in the steps:
// neither that approval nor the next automatic signature goes through.
async function revokeLost({ steps, owner, server, client, lost }) {
  const waiting = await requestSignature(server, client, "Reaction to approve", 7);
  await owner.deliver(waiting.job);
  await expect.poll(() => server.latest(client.key).state).toBe("awaiting_approval");
  const { account, job, deadline } = waiting.job;
  const query = new URLSearchParams({ account, job, deadline: String(deadline) });
  await owner.page.goto(`${webOrigin}/confirm?${query.toString()}`);
  const approve = button(owner.page, "今回だけ");
  await expect(approve).toBeEnabled();

  const card = steps.getByRole("listitem").filter({ hasText: "Desktop" });
  await expect(card).toContainText("ブラウザ・追加");
  await expect(heading(steps, MAKE_KIT)).toHaveCount(0);
  await button(card, "この端末を失くした").click();
  await button(steps.getByRole("dialog", { name: "Desktop" }), "失効する").click();
  // Hold the phone's own look at the server, so its screen still offers the approval when the server refuses it.
  await owner.page.route("**/v1/devices**", (route) => route.abort());
  const confirm = steps.getByRole("alertdialog", { name: "失効しますか？" });
  await expect(confirm).toContainText(`・鍵 ${lost.slice(0, 8)}…`);
  await button(confirm, "失効する").click();
  await expect
    .poll(() => server.membership().find(({ key }) => key === lost)?.state)
    .toBe("revoked");
  const denied = server.refusals(lost, job);
  await approve.click();
  await expect.poll(() => server.refusals(lost, job)).toBeGreaterThan(denied);
  await owner.page.unroute("**/v1/devices**");

  const automatic = await requestSignature(server, client, "Automatic after the revocation");
  await owner.deliver(automatic.job);
  await expect.poll(() => server.refusals(lost, automatic.job.job)).toBeGreaterThan(0);
  await delay(1_000);
  expect(server.latest(client.key)).toMatchObject({ state: "queued", fence: 0, signed: 0 });
  expect(client.count(waiting.request.id)).toBe(0);
  expect(client.count(automatic.request.id)).toBe(0);
}

function registrations(page) {
  return page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).length);
}

// oxlint-disable-next-line eslint/max-lines-per-function -- Lifecycle assertions follow the product workflow.
test("an iPhone Safari tab recovers from the kit, adds the home-screen app and is revoked by it", async ({
  world,
}) => {
  const { server } = world;
  const original = server.kitPath("original.rime");
  const replacement = server.kitPath("replacement.rime");
  const owner = await world.newDevice();
  const { client, keys } = await stage(
    "register, save the original kit and connect a client",
    async () => {
      await register(owner.page);
      await createKit(owner.page, await world.kitPage(), original);
      await owner.ready(server.membership()[0].key);
      return { client: await world.connect(owner), keys: server.keys() };
    },
  );
  const publicKey = keys.find(({ purpose }) => purpose === "user").key;
  const oldKit = server.membership().find(({ kit }) => kit !== null);

  const tab = await world.newTab();
  const devices = await tab.context.newPage();
  const state = (key) => server.membership().find((row) => row.key === key)?.state;
  const lost = server.membership()[0].key;
  const recovered = () =>
    server.membership().findLast(({ state: current, kit }) => current === "active" && kit === null);
  const steps = await stage("S1: the Safari tab recovers from the original kit", async () => {
    const before = new Set(server.membership().map(({ key }) => key));
    const popup = await recoverIntoSteps(tab, original);
    await expect.poll(() => state(oldKit.key)).toBe("revoked");
    expect(before.has(recovered().key)).toBe(false);
    expect(JSON.stringify(server.keys()) === JSON.stringify(keys), "Recovery keeps A and B").toBe(
      true,
    );
    return popup;
  });
  const tabKey = recovered().key;

  await stage("an unanswered question comes back on 「端末」 and after a reload", async () => {
    await expect(heading(steps, LOST)).toBeVisible();
    await devices.goto(`${webOrigin}/devices`);
    await expect(devices.getByText(REMINDER, { exact: true })).toBeVisible();
    // From here on this page has no periodic work (the list refresh, the clock of the steps): the next step has to
    // follow from the press alone.
    await steps.addInitScript(() => {
      const every = globalThis.setInterval;
      globalThis.setInterval = (run, ms, ...args) => (ms >= 5_000 ? 0 : every(run, ms, ...args));
    });
    await steps.reload();
    await expect(heading(steps, LOST)).toBeVisible();
  });

  await stage("the steps revoke the lost phone, which can no longer sign or approve", () =>
    revokeLost({ steps, owner, server, client, lost }),
  );
  await stage("nothing else is active: the steps move on to the new kit", async () => {
    await expect(steps.getByText(/「Desktop」は .+ に失効しました。/u)).toBeVisible();
    await button(steps.getByRole("dialog"), "閉じる").click();
    await expect(heading(steps, MAKE_KIT)).toBeVisible();
    await expect(steps.getByRole("link", { name: "キットのページを開く" })).toHaveAttribute(
      "href",
      kitOrigin,
    );
  });

  await stage(
    "S2: 「端末」 in the tab lists the revoked kit and N, without menu or notifications",
    async () => {
      await devices.goto(`${webOrigin}/devices`);
      await expectTabDevices(devices);
      await expect(devices.getByText("この端末", { exact: true })).toBeVisible();
      await expect(devices.getByText(REMINDER, { exact: true })).toHaveCount(0);
      expect(state(tabKey)).toBe("active");
      expect(state(oldKit.key)).toBe("revoked");
    },
  );

  await stage("S3: the tab makes the replacement kit", async () => {
    await tab.page.goto(kitOrigin);
    await replaceKit(tab.page, replacement);
    const newKit = server
      .membership()
      .find(({ state: current, kit }) => current === "active" && kit !== null);
    expect(Boolean(newKit && newKit.kit > oldKit.kit), "A new kit generation is active").toBe(true);
    await steps.reload();
    await expect(heading(steps, ADD_HOME)).toBeVisible();
  });

  const home = await world.newDevice();
  // Only the tab can give the new app its permissions. Hold that back on both of its Rime pages.
  const held = await Promise.all([holdPublication(steps), holdPublication(devices)]);
  const homeKey = await stage("S4: the tab adds the home-screen app by invite paste", async () => {
    const before = new Set(server.membership().map(({ key }) => key));
    await home.page.goto(`${webOrigin}/join`);
    await button(home.page, "招待コードを作る").click();
    const code = home.page.getByRole("textbox", { name: "招待コード", exact: true });
    await expect(code).toBeVisible();
    await devices.goto(`${webOrigin}/devices`);
    await expectTabDevices(devices);
    await button(devices, "端末を追加する").click();
    const add = devices.getByRole("dialog", { name: "端末を追加" });
    await add.getByLabel("招待コード", { exact: true }).fill(await code.inputValue());
    await add.getByLabel("名前", { exact: true }).fill(HOME);
    await button(add, "追加する").click();
    // The text says the add is done in this tab. It does not prove that the new membership is published (another
    // device may publish first, and the tab ignores a refresh error). S5's signature check is the proof.
    await expect(
      add.getByRole("status").filter({ hasText: "端末が追加されました。" }),
    ).toBeVisible();
    await expect(
      home.page.getByRole("status").filter({ hasText: "追加されました。" }),
    ).toBeVisible();
    const added = server
      .membership()
      .find(
        ({ key, kit, state: current }) => !before.has(key) && kit === null && current === "active",
      );
    expect(Boolean(added), "The home-screen app was enrolled").toBe(true);
    return added.key;
  });

  await stage(
    "the steps ask to revoke the tab only after the app got its permissions",
    async () => {
      await steps.reload();
      await expect(heading(steps, KEEP_TAB)).toBeVisible();
      await expect(heading(steps, REVOKE_TAB)).toHaveCount(0);
      await Promise.all(held.map((hold) => hold.release()));
      await expect(heading(steps, REVOKE_TAB)).toBeVisible({ timeout: 30_000 });
      await expect(heading(steps, KEEP_TAB)).toHaveCount(0);
    },
  );

  await stage("S5: sign through the home-screen app with the original public key", async () => {
    await home.ready(homeKey);
    const { request, job } = await requestSignature(server, client, "Safari tab recovery");
    await home.deliver(job);
    await verifySignature(server, client, request, publicKey, homeKey);
  });

  await stage("the tab never registered a service worker", async () => {
    await devices.goto(`${webOrigin}/devices`);
    await expectTabDevices(devices);
    expect(await registrations(devices)).toBe(0);
    await devices.goto(`${webOrigin}/recover`);
    await expect(devices.getByRole("heading", { name: "端末の復旧" })).toBeVisible();
    expect(await registrations(devices)).toBe(0);
  });

  await stage("the steps end with revoking the tab, and every link works in the tab", async () => {
    await devices.goto(`${webOrigin}/devices`);
    await devices.getByRole("link", { name: CONTINUE, exact: true }).click();
    await expect(heading(devices, REVOKE_TAB)).toBeVisible();
    await devices.getByRole("link", { name: "端末の一覧で、この端末の名前を確かめる" }).click();
    await expectTabDevices(devices);
    await devices.getByRole("banner").getByRole("link").click();
    await expect(heading(devices, REVOKE_TAB)).toBeVisible();
  });

  await stage("S6: the home-screen app revokes N", async () => {
    await home.page.goto(`${webOrigin}/devices`);
    await home.page.getByRole("button", { name: new RegExp(`^${RECOVERED}`, "u") }).click();
    await button(home.page.getByRole("dialog", { name: RECOVERED }), "失効する").click();
    await button(
      home.page.getByRole("alertdialog", { name: "失効しますか？" }),
      "失効する",
    ).click();
    await expect.poll(() => state(tabKey)).toBe("revoked");
    expect(state(homeKey)).toBe("active");
  });

  await stage("the revoked tab says so and names the way on", async () => {
    for (const path of ["/recover", "/devices"]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one page at a time in the same tab
      await devices.goto(`${webOrigin}${path}`);
      // oxlint-disable-next-line eslint/no-await-in-loop -- one page at a time in the same tab
      await expect(devices.getByText(/このタブの端末は失効しました。/u)).toBeVisible();
    }
  });

  await stage("S7: the other pages in the tab show the install notice", async () => {
    for (const path of ["/", "/confirm", "/clients"]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one page at a time in the same tab
      await devices.goto(`${webOrigin}${path}`);
      // oxlint-disable-next-line eslint/no-await-in-loop -- one page at a time in the same tab
      await expect(devices.getByRole("heading", { name: INSTALL_TITLE })).toBeVisible();
    }
    expect(await registrations(devices)).toBe(0);
  });
});
