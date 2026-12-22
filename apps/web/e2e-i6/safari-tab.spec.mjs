/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-member-access, typescript/no-unsafe-call, typescript/no-unsafe-argument, typescript/no-unsafe-return, typescript/strict-boolean-expressions, typescript/no-confusing-void-expression, typescript/strict-void-return -- Standalone Chromium fixture uses Playwright/CDP and SQLite values. */
// t460: an iPhone with only a kit file recovers into a Safari tab (N, no Push), checks 「端末」, makes the
// replacement kit, adds the home-screen app (H) by invite paste, signs through H and revokes N from H.
// The tab is emulated in Chromium (iPhone UA, no Push API or Notification, standalone false). iOS storage
// separation, ITP, the iOS opener and saving to Files are checked on the device only.
import { expect } from "@playwright/test";
import { requestSignature, stage, test, verifySignature } from "./flow.mjs";
import { kitOrigin, webOrigin } from "./server.mjs";
import { button, createKit, register, replaceKit } from "./browser.mjs";

const INSTALL_TITLE = "ホーム画面に追加してから開いてください";
const TAB_NOTICE =
  "この Safari のタブでは、署名と通知は使えません。まだなら先に、キットのページの「復旧済みのブラウザで新しいキットを作成」で新しい復旧キットを作って保管してください。次にホーム画面の Rime を、この画面の「端末を追加する」で追加してください。ホーム画面の Rime が使えるようになったら、ホーム画面の Rime からこの端末を失効させてください。";
const RECOVERED = "Recovered browser";
const HOME = "Home screen app";

async function expectTabDevices(page) {
  await expect(page.getByRole("heading", { name: "端末", level: 1 })).toBeVisible();
  await expect(page.getByText(TAB_NOTICE, { exact: true })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "メインメニュー" })).toHaveCount(0);
  await expect(page.getByText(/^承認待ち/u)).toHaveCount(0);
}

const OPEN_DEVICES = "端末一覧を開く";
const RECOVERED_HINT = "このブラウザの復旧がすでに終わっている場合は、端末一覧を開いてください。";
const MARKER = "t479-document-kept";

// A client-side navigation keeps the document, so a window marker set before the click survives it.
async function openDevicesWithoutLoad(page) {
  await page.evaluate((value) => {
    window.t479Marker = value;
  }, MARKER);
  await page.getByRole("link", { name: OPEN_DEVICES, exact: true }).click();
  await expect(page).toHaveURL(`${webOrigin}/devices`);
  await expectTabDevices(page);
  expect(await page.evaluate(() => window.t479Marker), "No document load").toBe(MARKER);
}

// Same steps as the shared `recover`, but the completion page is used instead of closed: the done state
// links to 「端末」 in the same document.
async function recoverThroughLink(tab, kitFile) {
  const { context, page } = tab;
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
  await expect(popup.getByText(RECOVERED_HINT, { exact: true })).toHaveCount(0);
  await openDevicesWithoutLoad(popup);
  await popup.close();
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
  const recovered = () =>
    server.membership().findLast(({ state: current, kit }) => current === "active" && kit === null);
  await stage("S1: the Safari tab recovers from the original kit", async () => {
    const before = new Set(server.membership().map(({ key }) => key));
    await recoverThroughLink(tab, original);
    await expect.poll(() => state(oldKit.key)).toBe("revoked");
    expect(before.has(recovered().key)).toBe(false);
    expect(JSON.stringify(server.keys()) === JSON.stringify(keys), "Recovery keeps A and B").toBe(
      true,
    );
  });
  const tabKey = recovered().key;

  await stage(
    "S2: 「端末」 in the tab lists the revoked kit and N, without menu or notifications",
    async () => {
      await devices.goto(`${webOrigin}/devices`);
      await expectTabDevices(devices);
      await expect(devices.getByText("この端末", { exact: true })).toBeVisible();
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
  });

  const home = await world.newDevice();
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

  await stage(
    "the fresh recovery page in the tab links to 「端末」 without a document load",
    async () => {
      await devices.goto(`${webOrigin}/recover`);
      await expect(devices.getByRole("button", { name: "復旧を再開", exact: true })).toBeVisible();
      await expect(devices.getByText(RECOVERED_HINT, { exact: true })).toBeVisible();
      await openDevicesWithoutLoad(devices);
    },
  );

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
