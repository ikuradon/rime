/* oxlint-disable eslint/max-lines, typescript/no-unsafe-assignment, typescript/no-unsafe-member-access, typescript/no-unsafe-call, typescript/no-unsafe-argument, typescript/no-unsafe-return, typescript/strict-boolean-expressions, typescript/no-confusing-void-expression, typescript/strict-void-return -- Standalone Chromium fixture uses Playwright/CDP and SQLite values. */
import { expect } from "@playwright/test";
import { observeRegistration } from "./registration-diagnostics.mjs";
import { kitOrigin, webOrigin } from "./server.mjs";

export const button = (page, name) => page.getByRole("button", { name, exact: true });
const KIT_ACTIVE = "復旧キットが有効になりました。";
export const link = (page, name) => page.getByRole("link", { name, exact: true });
const status = (page, text) =>
  expect(page.getByRole("status").filter({ hasText: text })).toBeVisible();

export async function device(browser, server) {
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  await context.grantPermissions(["notifications"], { origin: webOrigin });
  await context.addInitScript(installPushStub, server.pushAddress());
  const page = await context.newPage();
  return control(context, page, server);
}

// t460: an iPhone Safari tab that was not added to the home screen. WebKit exposes no Push API or
// Notification there, and navigator.standalone is false. No push stub: the tab has nothing to stub.
const IPHONE_SAFARI =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 27_3 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.3 Mobile/15E148 Safari/604.1";

export async function safariTab(browser) {
  const context = await browser.newContext({
    ignoreHTTPSErrors: true,
    userAgent: IPHONE_SAFARI,
    viewport: { width: 390, height: 844 },
  });
  await context.addInitScript(removePush);
  const page = await context.newPage();
  return { context, page };
}

function removePush() {
  for (const name of ["PushManager", "PushSubscription", "Notification"]) delete globalThis[name];
  Object.defineProperty(Navigator.prototype, "standalone", {
    configurable: true,
    get: () => false,
  });
}

function installPushStub(subscriptionAddress) {
  if (!("PushManager" in globalThis)) return;
  // Substitute browser permission and subscription for the external Push
  // service. The product still registers this subscription with the real API.
  Object.defineProperty(Notification, "permission", { get: () => "granted" });
  let subscription = null;
  Object.defineProperties(PushManager.prototype, {
    getSubscription: { value: () => Promise.resolve(subscription) },
    subscribe: {
      value: ({ applicationServerKey }) => {
        subscription = {
          options: { applicationServerKey: applicationServerKey.buffer },
          toJSON: () => subscriptionAddress,
          unsubscribe: () => {
            subscription = null;
            return Promise.resolve(true);
          },
        };
        return Promise.resolve(subscription);
      },
    },
  });
}

/** Headless Chromium keeps every page in front, so the page is told what a phone tells it. */
export const front = (page, visible) =>
  page.evaluate(
    (state) => {
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
      document.dispatchEvent(new Event("visibilitychange"));
    },
    visible ? "visible" : "hidden",
  );

function updateWorker(page) {
  return page.evaluate(async () => {
    await (await navigator.serviceWorker.ready).update();
  });
}

async function control(context, page, server) {
  const session = await context.newCDPSession(page);
  const versions = new Map();
  session.on("ServiceWorker.workerVersionUpdated", ({ versions: changed }) => {
    for (const version of changed) versions.set(version.versionId, version);
  });
  await session.send("ServiceWorker.enable");
  const active = () =>
    [...versions.values()].findLast(
      ({ status: state, scriptURL }) =>
        state === "activated" && new URL(scriptURL).origin === webOrigin,
    );
  return {
    context,
    page,
    version: () => active()?.versionId,
    async ready(key, previousVersion) {
      await page.goto(`${webOrigin}/settings/notifications`);
      await expect
        .poll(() => page.evaluate(() => navigator.serviceWorker.controller?.state === "activated"))
        .toBe(true);
      if (previousVersion !== undefined) {
        await updateWorker(page);
        await expect(page.getByRole("switch", { name: /^通知に詳細を出す/u })).toBeVisible();
      }
      await expect
        .poll(() => active() !== undefined && active()?.versionId !== previousVersion)
        .toBe(true);
      await expect(page.getByText("いまの状態: オン", { exact: true })).toBeVisible();
      await expect.poll(() => server.subscribed(key)).toBe(true);
    },
    async deliver({ account, job, deadline }) {
      await expect.poll(() => active()?.registrationId !== undefined).toBe(true);
      const registrationId = active()?.registrationId;
      if (!registrationId) throw new Error("No activated product service worker");
      await session.send("ServiceWorker.deliverPushMessage", {
        origin: webOrigin,
        registrationId,
        data: JSON.stringify({ type: "job", account_id: account, job_id: job, deadline }),
      });
    },
    async stop() {
      const worker = active();
      if (!worker || worker.runningStatus !== "running")
        throw new Error("No running service worker");
      await session.send("ServiceWorker.stopWorker", { versionId: worker.versionId });
      await expect.poll(() => active()?.runningStatus).toBe("stopped");
    },
  };
}

export async function register(page) {
  await page.goto(`${webOrigin}/register`);
  await page.getByLabel("この端末の名前").fill("Desktop");
  const diagnostics = process.env["RIME_F9_DIAGNOSTICS"];
  const observe = diagnostics === undefined ? undefined : observeRegistration(page, diagnostics);
  let registered = false;
  try {
    await button(page, "登録する").click();
    if (diagnostics === undefined) {
      await status(page, "登録が終わりました。");
    } else {
      // Both key enrollments and the final save have to finish.
      await expect(
        page.getByRole("status").filter({ hasText: "登録が終わりました。" }),
      ).toBeVisible({
        timeout: 60_000,
      });
    }
    registered = true;
  } finally {
    observe?.(registered);
  }
  await link(page, "端末のページでキットを作る").click();
}

const comparison = (page) => page.getByRole("list", { name: /.+/u }).filter({ visible: true });
const matches = (page) => page.getByRole("button", { name: /同じ順で同じ/u });

/**
 * The eight digits go into the default field as the other screen shows them, and the add ends on both screens. With
 * `slow`, the first device cannot publish the permissions for the new one before the caller releases it.
 */
export async function pair(first, second, slow) {
  await second.goto(`${webOrigin}/join`);
  await button(second, "カメラを使わず絵文字で照合する").click();
  const boxes = second
    .getByRole("group", { name: "照合コード", exact: true })
    .locator(".cells span");
  await expect(boxes).toHaveText(Array.from({ length: 8 }, () => /^\s*[0-9]\s*$/u));
  const code = (await boxes.allInnerTexts()).join("");
  await first.goto(`${webOrigin}/devices`);
  await button(first, "端末を追加する").click();
  const add = first.getByRole("dialog", { name: "端末を追加" });
  await add.getByLabel("名前", { exact: true }).fill("Paired browser");
  const entry = add.getByRole("form", { name: "照合コード" }).getByRole("textbox");
  await entry.click();
  // Typed, not pasted: a phone has no clipboard in common with the other screen.
  await first.keyboard.type(code);
  await expect(entry).toHaveValue(code);
  await button(add, "絵文字で照合する").click();
  // Compare the accessible values produced by the two implementations. No
  // assumptions about number of symbols, punctuation or the order of UI elements.
  await Promise.all([expect(matches(first)).toBeVisible(), expect(matches(second)).toBeVisible()]);
  const [left, right] = await Promise.all(
    [comparison(add), comparison(second)].map((value) => value.getAttribute("aria-label")),
  );
  expect(Boolean(left) && left === right, "Both devices display the same comparison value").toBe(
    true,
  );
  await Promise.all([matches(first).click(), matches(second).click()]);
  await status(second, "追加されました。");
  await status(add, "端末が追加されました。");
  await expect(add.getByText("端末の追加を続けています…")).toHaveCount(0);
  const handing = add.getByText("新しい端末にアプリの許可を渡しています");
  if (slow) await expect(handing).toBeVisible();
  else await expect(handing).toHaveCount(0);
  await link(second, "ホームへ").click();
}

async function saveKit(page, path) {
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    link(page, "新しいキットを保存").click(),
  ]);
  await download.saveAs(path);
  await page.getByLabel("保存したファイル").setInputFiles(path);
  await status(page, "新しいキットを確認しました。");
}

export async function createKit(page, kit, path, name = "Original kit") {
  await offerKit(page, kit, name);
  await finishKit(kit, path);
}

/** On the kit page, after `offerKit`: the WebApp must publish the pairing offer before the kit reads it. */
export async function finishKit(kit, path) {
  await button(kit, "ファイルの作成へ進む").click();
  await saveKit(kit, path);
}

/** Up to the point where Rime accepted the kit page's code and waits for the file. */
export async function offerKit(page, kit, name) {
  await kit.goto(kitOrigin);
  await button(kit, "最初のキットを作る・作り直す").click();
  const code = kit.getByRole("textbox", { name: "招待コード", exact: true });
  await expect(code).toBeVisible();
  const add = page.getByRole("dialog", { name: "端末を追加" });
  // After giving up an attempt, the sheet is still open.
  if (!(await add.isVisible())) await button(page, "端末を追加する").click();
  await add.getByLabel("招待コード", { exact: true }).fill(await code.inputValue());
  await add.getByLabel("名前", { exact: true }).fill(name);
  await add.getByLabel("種類").selectOption("recovery_kit");
  await button(add, "追加する").click();
  await status(add, "キットのページでファイルを保存して読み戻してください。");
}

// The message about the kit follows its state in the list: it goes away while the kit is being revoked.
export async function revokeAndKeepKit(page) {
  const add = page.getByRole("dialog", { name: "端末を追加" });
  // Rime asks for nothing more on the kit page once the kit is active.
  await status(add, KIT_ACTIVE);
  await expect(add.getByRole("status").filter({ hasText: "キットのページで" })).toHaveCount(0);
  await button(add, "閉じる").click();
  await status(page, KIT_ACTIVE);
  await page.getByRole("button", { name: /^Original kit/u }).click();
  const kit = page.getByRole("dialog", { name: "Original kit" });
  await button(kit, "失効する").click();
  await button(page.getByRole("alertdialog", { name: "失効しますか？" }), "失効する").click();
  await status(kit, "キットを失効する手続きを始めました。");
  await expect(page.getByText(KIT_ACTIVE)).toHaveCount(0);
  await button(kit, "失効を取り消す").click();
  await status(kit, "キットの失効を取り消しました。");
}

export async function recover(deviceContext, kitFile) {
  // The completion popup and the kit origin share a browser profile, while the
  // two original devices and the kit creation each have their own profile.
  const { context, page } = deviceContext;
  await page.goto(kitOrigin);
  await page.getByLabel("復旧キットのファイル").setInputFiles(kitFile);
  const [popup] = await Promise.all([
    context.waitForEvent("page"),
    button(page, "復旧を開始").click(),
  ]);
  await status(page, "WebApp の新しい端末を復旧しました。");
  await popup.close();
}

export async function rejectMissingLog(page, kitFile) {
  await page.goto(kitOrigin);
  const records = "**/v1/sync/records/after/*";
  await page.route(records, async (route) => {
    const response = await route.fetch();
    const intact = await response.json();
    // Keep the real advertised head but omit its authenticated continuation.
    await route.fulfill({ response, json: { ...intact, records: [] } });
  });
  try {
    await page.getByLabel("復旧キットのファイル").setInputFiles(kitFile);
    await expect(page.getByRole("alert")).toContainText("復旧の引き継ぎをまだ確認できていません");
    await expect(button(page, "復旧を開始")).toBeDisabled();
  } finally {
    await page.unroute(records);
  }
}

export async function replaceKit(page, path) {
  const [popup] = await Promise.all([
    page.context().waitForEvent("page"),
    button(page, "復旧済みのブラウザで新しいキットを作成").click(),
  ]);
  await saveKit(page, path);
  await popup.close();
}

/** How many requests 履歴 lists under each filter, and the last use of the one app, on this device. */
export async function historyOn(page) {
  await page.goto(`${webOrigin}/history`);
  const rows = page.getByRole("tabpanel").getByRole("listitem");
  await expect(rows.first()).toBeVisible();
  await expect(page.getByText("結果を確かめています")).toHaveCount(0);
  const listed = async (filter) => {
    await button(page, filter).click();
    return rows.count();
  };
  const counts = {
    automatic: await listed("自動"),
    allowed: await listed("確認して許可"),
    denied: await listed("拒否"),
  };
  await page.goto(`${webOrigin}/clients`);
  return { ...counts, used: await page.getByTestId("last-used").textContent() };
}
