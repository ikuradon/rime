/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-member-access, typescript/no-unsafe-call, typescript/no-unsafe-argument, typescript/no-unsafe-return, typescript/strict-boolean-expressions, eslint/max-lines-per-function, eslint/max-statements -- This Chromium scenario follows the real enrollment, consent and publication workflow. */
import { expect } from "@playwright/test";
import { createKit, pair, register } from "../e2e-i6/browser.mjs";
import { stage, test } from "../e2e-i6/flow.mjs";
import { webOrigin } from "../e2e-i6/server.mjs";
import { button, kitPage, status } from "./hold-support.mjs";
import { holdFixture, readDeviceSecret, storage, writer } from "./writer.mjs";

test("F9 presents descendants of a retired intermediary and excludes them from H+1", async ({
  world,
}) => {
  const { server } = world;
  const owner = await world.newDevice();
  const later = await world.newDevice();
  const honest = await world.newDevice();
  const intermediary = await world.newDevice();
  const child = await world.newDevice();
  const first = server.kitPath("used.rime");
  const descendantFile = server.kitPath("descendant.rime");
  const credentials = [];
  const credential = async ({ page }) => {
    const device = await writer(await readDeviceSecret(page));
    credentials.push(device);
    return device;
  };
  await stage("create genuine registrations with two links and a kit descendant", async () => {
    await register(owner.page);
    await createKit(owner.page, await world.kitPage(), first);
    await pair(owner.page, later.page);
    await pair(owner.page, honest.page);
    await pair(owner.page, intermediary.page);
    await pair(intermediary.page, child.page);
    await intermediary.page.goto(`${webOrigin}/devices`);
    await createKit(intermediary.page, await world.kitPage(), descendantFile);
  });
  const db = storage(server);
  const fixture = holdFixture(server);
  try {
    const [author, second, outside, retired, descendant] = await Promise.all([
      credential(owner),
      credential(later),
      credential(honest),
      credential(intermediary),
      credential(child),
    ]);
    const account = await author.account();
    const [usedKit, descendantKit] = db.devices().filter(({ kit }) => kit !== null);
    const targets = [retired.key, descendant.key, descendantKit.key];
    await stage("retire the intermediary and set the incident's enrollment evidence", async () => {
      await author.call("POST", `/v1/devices/${retired.key}/revoke`, {});
      await expect
        .poll(async () => {
          await owner.page.goto(`${webOrigin}/devices`);
          return db.published(account);
        })
        .toBe(true);
      await author.appendMarked(Uint8Array.of(0x7b));
      const { head } = await author.call("GET", "/v1/sync/records/after/0");
      // The actual initiator, recipient, and purposes remain those created by the product UI.
      expect(fixture.placeEnrollmentsAt(account, head, targets)).toEqual([2, 2, 2]);
      await second.appendMarked(Uint8Array.of(0x7b));
    });
    const kit = await kitPage(world, first);
    await stage("show S and the transitive D before any consent", async () => {
      await button(kit, "復旧を始める").click();
      await status(kit, "一覧の端末とキットを失効させます。");
      const authors = kit.getByRole("list", { name: "範囲で書込み・委任" });
      const added = kit.getByRole("list", { name: "範囲内に追加" });
      await expect(authors.getByRole("listitem")).toHaveCount(2);
      await expect(authors).toContainText(author.key);
      await expect(authors).toContainText(second.key);
      await expect(added.getByRole("listitem")).toHaveCount(3);
      await expect(added).toContainText(retired.key);
      await expect(added).toContainText(descendant.key);
      await expect(added).toContainText(descendantKit.key);
      await expect(added).not.toContainText(outside.key);
      expect(db.devices().find(({ key }) => key === descendant.key)?.state).toBe("active");
      await kit
        .getByLabel("判定の見落としや不具合で、自分の端末も一覧に含まれることがあります。")
        .check();
      await kit
        .getByLabel("確定した失効は戻せません。失効させた端末は、後で登録し直せます。")
        .check();
      await button(kit, "一覧の端末とキットを失効させる").click();
      await status(kit, "一覧の失効を確認しました。");
    });
    const head = fixture.head();
    await stage("publish H+1 and verify its recipients and the old authorizations", async () => {
      const [n] = await Promise.all([
        kit.context().waitForEvent("page"),
        button(kit, "新しいブラウザで続ける").click(),
      ]);
      await status(n, "この端末で復旧できました。");
      const recovered = await credential({ page: n });
      expect(fixture.publications()).toEqual([{ id: expect.any(String), seq: head + 1 }]);
      const { wraps } = await recovered.call("GET", `/v1/sync/checkpoints/${head + 1}/wraps`);
      expect(wraps).toHaveLength(2);
      expect(new Set(wraps.map(({ recipient_key: key }) => key))).toEqual(
        new Set([outside.key, recovered.key]),
      );
      const revoked = db.devices().filter(({ state }) => state === "revoked");
      expect(new Set(revoked.map(({ key }) => key))).toEqual(
        new Set([...targets, author.key, second.key, usedKit.key]),
      );
      await Promise.all(
        [author, second, retired, descendant].map((device) =>
          expect(device.call("GET", "/v1/sync/records/after/0")).rejects.toThrow(": 403"),
        ),
      );
    });
    await stage("the excluded kit file cannot open a new recovery", async () => {
      const revoked = await kitPage(world, descendantFile);
      await expect(revoked.getByRole("alert")).toBeVisible();
      await expect(button(revoked, "復旧を始める")).toHaveCount(0);
      await expect(button(revoked, "復旧を開始")).toBeDisabled();
    });
  } finally {
    for (const opened of credentials) opened.free();
    fixture.close();
    db.close();
  }
});
