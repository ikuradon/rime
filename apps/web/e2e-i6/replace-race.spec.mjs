/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-member-access, typescript/no-unsafe-call, typescript/no-unsafe-argument, typescript/no-unsafe-return, typescript/strict-boolean-expressions, typescript/no-confusing-void-expression, typescript/strict-void-return -- Standalone Chromium fixture uses Playwright/CDP and SQLite values. */
// A replacement kit made by a recovered browser while another WebApp page rotates the permission log.
// Activating the new kit tells every other open page to rotate the log. The popup's own publication can lose that
// race. It must retry, and a failure after the server activated the kit must say what is true.
import { expect } from "@playwright/test";
import { button, createKit, recover, register } from "./browser.mjs";
import { stage, test } from "./flow.mjs";
import { kitOrigin, webOrigin } from "./server.mjs";

const verified = "新しいキットを確認しました。";

async function setup(world) {
  const owner = await world.newDevice();
  await stage("register O", () => register(owner.page));
  const original = world.server.kitPath("original.rime");
  await stage("O makes the first kit", async () =>
    createKit(owner.page, await world.kitPage(), original),
  );
  const m = await world.newDevice();
  await stage("4.7 with the first kit into M", () => recover(m, original));
  await owner.page.goto(`${webOrigin}/devices`);
  await expect(owner.page.getByRole("button", { name: "端末を追加する" })).toBeVisible();
  return { owner, m };
}

/** What a devices_changed push does in an open WebApp page (service worker, then BroadcastChannel). */
function nudge(page) {
  return page.evaluate(() => {
    const channel = new BroadcastChannel("rime-account");
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel has no target origin
    channel.postMessage({ type: "devices_changed" });
    channel.close();
  });
}

function epochPublished(page) {
  return page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname === "/v1/sync/epochs" &&
      response.status() === 200,
    { timeout: 45_000 },
  );
}

function newestKit(server) {
  return server
    .membership()
    .filter(({ kit }) => kit !== null)
    .reduce((best, row) => (best === null || row.kit > best.kit ? row : best), null);
}

/** Opens the replacement popup, saves the file, then lets `beforeReadBack` hold the popup's next membership request. */
async function startReplacement(m, path, beforeReadBack) {
  await m.page.goto(kitOrigin);
  const [popup] = await Promise.all([
    m.context.waitForEvent("page"),
    button(m.page, "復旧済みのブラウザで新しいキットを作成").click(),
  ]);
  const [download] = await Promise.all([
    m.page.waitForEvent("download"),
    m.page.getByRole("link", { name: "新しいキットを保存", exact: true }).click(),
  ]);
  await download.saveAs(path);
  await beforeReadBack();
  await m.page.getByLabel("保存したファイル").setInputFiles(path);
  return popup;
}

function outcomeOf(page, timeout = 90_000) {
  return Promise.race([
    page
      .getByRole("status")
      .filter({ hasText: verified })
      .waitFor({ timeout })
      .then(() => "verified"),
    page
      .getByRole("alert")
      .first()
      .waitFor({ timeout })
      .then(() => "alert"),
  ]);
}

function popupAlert(popup) {
  if (popup.isClosed()) return Promise.resolve("");
  return popup
    .getByRole("alert")
    .first()
    .innerText({ timeout: 3_000 })
    .catch(() => "");
}

/** Presses the button again on the kit page that failed: it must finish with the same file, asking for no new one. */
async function retryOnSamePage(m) {
  const [retry] = await Promise.all([
    m.context.waitForEvent("page"),
    button(m.page, "復旧済みのブラウザで新しいキットを作成").click(),
  ]);
  const result = await Promise.race([
    outcomeOf(m.page, 60_000),
    m.page
      .getByRole("link", { name: "新しいキットを保存", exact: true })
      .waitFor({ timeout: 60_000 })
      .then(() => "asks for a new file"),
  ]);
  expect(result).toBe("verified");
  await retry.close().catch(() => {});
}

async function checkSavedFile(world, path) {
  const page = await world.kitPage();
  await page.goto(kitOrigin);
  await page.getByLabel("復旧キットのファイル").setInputFiles(path);
  await expect(page.getByRole("status").filter({ hasText: "キットを確認しました。" })).toBeVisible({
    timeout: 60_000,
  });
}

test("another page rotates the permission log first: the replacement still verifies, with no alert", async ({
  world,
}) => {
  const { owner, m } = await setup(world);
  const before = newestKit(world.server)?.kit ?? 0;
  let held = false;
  const path = world.server.kitPath("race.rime");
  const popup = await startReplacement(m, path, () =>
    // Hold the popup's membership probe until O has rotated: the probe then finds the log already moved.
    m.context.route("**/v1/sync/records", async (route) => {
      if (route.request().method() !== "POST" || held) return route.continue();
      held = true;
      const published = epochPublished(owner.page);
      await nudge(owner.page);
      await published;
      return route.continue();
    }),
  );
  expect(await outcomeOf(m.page)).toBe("verified");
  expect(held).toBe(true);
  await expect(m.page.getByRole("alert")).toHaveCount(0);
  expect(await popupAlert(popup)).toBe("");
  const kit = newestKit(world.server);
  expect(kit.kit).toBeGreaterThan(before);
  expect(kit.state).toBe("active");
  await popup.close().catch(() => {});
  await m.context.unroute("**/v1/sync/records");
  await checkSavedFile(world, path);
});

test("a failure after the server activated the new kit says only that it is registered, and the retry keeps the same file", async ({
  world,
}) => {
  const { m } = await setup(world);
  const before = newestKit(world.server)?.kit ?? 0;
  const path = world.server.kitPath("after-activation.rime");
  const popup = await startReplacement(m, path, () =>
    // Not a conflict: the popup's publication cannot reach the server at all.
    m.context.route("**/v1/sync/records", (route) =>
      route.request().method() === "POST" ? route.abort("failed") : route.continue(),
    ),
  );
  expect(await outcomeOf(m.page)).toBe("alert");
  const kitAlert = await m.page.getByRole("alert").first().innerText();
  expect(kitAlert).toContain("新しいキットは登録済みです。");
  expect(kitAlert).toContain("保存したファイルの確認は終わっていません。");
  expect(kitAlert).toContain("このページを開いたまま");
  expect(kitAlert).toContain("同じファイルのまま続けられます。");
  // Here the recovering kit was the only one, so no kit is in its grace period: the text must not say so.
  expect(kitAlert).not.toContain("猶予");
  expect(kitAlert).not.toContain("前のキット");
  // Not the texts of a failure before activation, and not "the window closed".
  expect(kitAlert).not.toContain("作成を再試行してください");
  expect(kitAlert).not.toContain("保存したファイルを使わず");
  expect(kitAlert).not.toContain("閉じたか");
  const popupText = await popupAlert(popup);
  expect(popupText).not.toBe("");
  expect(popupText).not.toContain("競合");
  const kit = newestKit(world.server);
  expect(kit.kit).toBeGreaterThan(before);
  expect(kit.state).toBe("active");
  await popup.close().catch(() => {});

  await stage("the retry on the same kit page finishes with the same file", async () => {
    await m.context.unroute("**/v1/sync/records");
    await retryOnSamePage(m);
    expect(newestKit(world.server).kit).toBe(kit.kit);
  });
});

test("a failure before the server activated the new kit keeps the text that says not to use the file", async ({
  world,
}) => {
  const { m } = await setup(world);
  await m.page.goto(kitOrigin);
  const [popup] = await Promise.all([
    m.context.waitForEvent("page"),
    button(m.page, "復旧済みのブラウザで新しいキットを作成").click(),
  ]);
  // The popup goes away before the kit is saved and read back.
  await popup.close();
  await expect(m.page.getByRole("alert").first()).toBeVisible({ timeout: 60_000 });
  const text = await m.page.getByRole("alert").first().innerText();
  expect(text).toContain("検証が完了するまで保存したファイルを使わず、作成を再試行してください。");
  expect(text).not.toContain("登録済み");
});

test("three lost races after activation say the check is open, and claim nothing about the new kit", async ({
  world,
}) => {
  const { m } = await setup(world);
  const path = world.server.kitPath("lost-races.rime");
  const popup = await startReplacement(m, path, () =>
    // Every probe finds the log already moved, so every attempt of the popup is a conflict.
    m.context.route("**/v1/sync/records", (route) =>
      route.request().method() === "POST"
        ? route.fulfill({ json: { result: "behind" } })
        : route.continue(),
    ),
  );
  expect(await outcomeOf(m.page)).toBe("alert");
  const kitAlert = await m.page.getByRole("alert").first().innerText();
  expect(kitAlert).toContain("新しいキットの権限ログの確認は終わっていません。");
  expect(kitAlert).toContain("このページを開いたまま");
  expect(kitAlert).not.toContain("登録済み");
  expect(kitAlert).not.toContain("猶予");
  expect(kitAlert).not.toContain("作成を再試行してください");
  expect(kitAlert).not.toContain("閉じたか");
  const popupText = await popupAlert(popup);
  expect(popupText).toContain("権限ログの公開が中断されました。");
  expect(popupText).not.toContain("競合");
  await popup.close().catch(() => {});

  await stage(
    "with the log reachable again, the same page finishes with the same file",
    async () => {
      await m.context.unroute("**/v1/sync/records");
      await retryOnSamePage(m);
    },
  );
});
