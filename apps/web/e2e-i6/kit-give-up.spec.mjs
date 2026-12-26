/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-member-access, typescript/no-unsafe-call, typescript/no-unsafe-argument, typescript/no-unsafe-return, typescript/strict-boolean-expressions, typescript/no-confusing-void-expression, typescript/strict-void-return -- Standalone Chromium fixture uses Playwright and SQLite values. */
// The kit page is gone after Rime accepted its code (on an iPhone, Safari can drop the tab). The user finds the waiting
// attempt again, ends it in Rime, and makes a kit with a new code at once.
import { expect } from "@playwright/test";
import { button, createKit, finishKit, offerKit, register } from "./browser.mjs";
import { stage, test } from "./flow.mjs";

const MAKING = "復旧キットを作成中です。";

async function giveUp(page) {
  const add = page.getByRole("dialog", { name: "端末を追加" });
  await button(add, "このキットをやめる").click();
  const question = page.getByRole("alertdialog", { name: "このキットをやめますか？" });
  await button(question, "このキットをやめる").click();
  await expect(
    add.getByRole("status").filter({ hasText: "このキットの作成をやめました。" }),
  ).toBeVisible();
}

async function reloadedSheet(page) {
  await page.reload();
  const add = page.getByRole("dialog", { name: "端末を追加" });
  await expect(add.getByRole("status").filter({ hasText: MAKING })).toBeVisible();
  await expect(button(add, "このキットをやめる")).toBeEnabled();
  await expect(button(add, "追加する")).toBeDisabled();
}

test("a kit whose page was lost is given up in Rime, and a new code makes an active kit at once", async ({
  world,
}) => {
  const { page } = await world.newDevice();
  const { server } = world;
  const states = () =>
    Object.fromEntries(server.membership().map(({ name, state }) => [name, state]));
  await stage("register, with one active kit", async () => {
    await register(page);
    await createKit(page, await world.kitPage(), server.kitPath("first.rime"));
    await expect(page.getByRole("status").filter({ hasText: "有効になりました" })).toBeVisible();
  });

  await stage("the kit page is lost after its code was accepted", async () => {
    const kit = await world.kitPage();
    await offerKit(page, kit, "Lost kit");
    await kit.close();
  });

  await stage("the waiting attempt is found again after leaving the page", async () => {
    await button(page, "閉じる…").click();
    await button(page.getByRole("alertdialog", { name: "閉じますか？" }), "閉じる").click();
    const waiting = page.getByRole("main").getByRole("status").filter({ hasText: MAKING });
    await expect(waiting).toBeVisible();
    await page.locator('nav a[href="/"]').first().click();
    await expect(page.getByRole("heading", { level: 1, name: "ホーム" })).toBeVisible();
    await page.goBack();
    await expect(waiting).toBeVisible();
    await button(page, "作成中のキットを開く").click();
  });

  await stage("the open sheet still has the attempt after a reload", () => reloadedSheet(page));

  await stage("giving up ends that attempt only", async () => {
    await giveUp(page);
    await expect(page.getByText("Lost kit")).toHaveCount(0);
    expect(states()).toMatchObject({ "Original kit": "active", "Lost kit": "enrolling" });
  });

  await stage("a new code is accepted at once and ends with an active kit", async () => {
    await createKit(page, await world.kitPage(), server.kitPath("second.rime"), "Second kit");
    expect(states()).toMatchObject({
      "Original kit": "revocation_pending",
      "Lost kit": "enrolling",
      "Second kit": "active",
    });
  });
});

// t549: iOS ends a page in the background, and the user comes back to a page that was loaded again.
test("a kit that is being made ends as an active kit although Rime was loaded again", async ({
  world,
}) => {
  const { page } = await world.newDevice();
  const { server } = world;
  await stage("register", () => register(page));
  const kit = await world.kitPage();
  await stage("Rime is loaded again after it accepted the code", async () => {
    await offerKit(page, kit, "Only kit");
    await page.reload();
    await expect(page.getByRole("status").filter({ hasText: MAKING })).toBeVisible();
  });
  await stage("the kit page finishes, and Rime says that the kit is active", async () => {
    await finishKit(kit, server.kitPath("only.rime"));
    await expect(page.getByRole("status").filter({ hasText: "有効になりました" })).toBeVisible();
    expect(server.membership().map(({ name, state }) => [name, state])).toContainEqual([
      "Only kit",
      "active",
    ]);
  });
});
