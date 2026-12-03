/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-member-access, typescript/no-unsafe-call, typescript/no-unsafe-argument, typescript/no-unsafe-return, typescript/strict-boolean-expressions -- Standalone Chromium fixture uses Playwright and SQLite values. */
import { expect } from "@playwright/test";
import { currentSyncRules, knownSyncRules } from "../../../packages/api-types/src/sync-rules.ts";
import { stage, test } from "../e2e-i6/flow.mjs";
import {
  beginAndRevoke,
  button,
  CONFIRM_TARGETS,
  incident,
  kitPage,
  status,
} from "./hold-support.mjs";
import { readDeviceSecret, writer } from "./writer.mjs";

const repairControl = "**/v1/sync/log-repair";
const revoke = (request) =>
  request.method() === "POST" && request.postDataJSON()?.action === "revoke";

// oxlint-disable-next-line eslint/max-lines-per-function -- Both deployments use the same store and test account.
test("a same-series log with old marks is diagnosed again after the server release changes", async ({
  world,
}) => {
  const oldServer = process.env["RIME_F9_PREVIOUS_SERVER"];
  const oldKit = process.env["RIME_F9_PREVIOUS_KIT"];
  const oldWeb = process.env["RIME_F9_PREVIOUS_WEB"];
  const oldWasm = process.env["RIME_F9_PREVIOUS_WASM"];
  const newKit = process.env["RIME_KIT_BUILD_DIR"];
  if (
    oldServer === undefined ||
    oldKit === undefined ||
    oldWeb === undefined ||
    oldWasm === undefined ||
    newKit === undefined
  )
    throw new Error("expected the old and current releases from test-f9-rb.sh");
  // Registration writes checkpoints, so the history must start on the older release too.
  await world.server.restart("shared", oldServer);
  await world.server.serveBuilds("shared", oldWeb, oldKit);
  const current = currentSyncRules();
  const { first, db, fixture, close } = await incident(world, {
    async writeIncident(_author, page) {
      const historical = await writer(await readDeviceSecret(page), oldWasm);
      try {
        const previous = await historical.call("GET", "/v1/server");
        expect(previous.rules_id).not.toBe(current.rules_id);
        expect(knownSyncRules(previous.rules_id)?.series).toBe(current.series);
        await historical.appendMarked(Uint8Array.of(0x7b), previous.rules_id);
        await historical.appendMarked(Uint8Array.of(0x7b), previous.rules_id);
        const { head } = await historical.call("GET", "/v1/sync/records/after/0");
        // No repair round exists yet. The stale writer is rejected by the deployed rule.
        await world.server.restart("shared");
        await expect(
          historical.appendMarked(Uint8Array.of(0x7b), previous.rules_id),
        ).rejects.toThrow("POST /v1/sync/records: 409");
        expect((await historical.call("GET", "/v1/sync/records/after/0")).head).toEqual(head);
        await world.server.restart("shared", oldServer);
      } finally {
        historical.free();
      }
    },
  });
  try {
    const head = fixture.head();
    await stage("pause while the kit and server advertise different releases", async () => {
      await world.server.serveKit(newKit);
      const old = await kitPage(world, first);
      await status(old, "権限ログが最初に読めなくなった位置");
      await button(old, "復旧を始める").click();
      await expect(old.getByRole("alert")).toContainText("復旧に必要な条件を確認できていません。");
      expect(fixture.openRound()).toBeUndefined();
      expect(db.devices().filter(({ state }) => state === "revoked")).toEqual([]);
      expect(fixture.head()).toBe(head);
    });

    const previous = await stage("make an unconfirmed round in the real old kit", async () => {
      await world.server.serveKit(oldKit);
      const kit = await kitPage(world, first);
      await button(kit, "復旧を始める").click();
      await status(kit, CONFIRM_TARGETS);
      return kit;
    });
    const before = fixture.openRound();
    expect(before.generation).toBe(1);

    await stage("the current server rejects a saved old revocation POST", async () => {
      await resendOldRevocation(world, previous);
      expect(fixture.openRound()).toEqual(before);
      expect(db.devices().filter(({ state }) => state === "revoked")).toEqual([]);
      expect(fixture.head()).toBe(head);
    });

    await stage(
      "restart the current server and publish from a new diagnosis of the old marks",
      async () => {
        await world.server.serveBuilds("shared");
        const restarted = await kitPage(world, first);
        await button(restarted, "復旧を始める").click();
        await status(restarted, CONFIRM_TARGETS);
        await button(restarted, "中止する").click();
        await status(restarted, "この回は終了しました。");
        const kit = await beginAndRevoke(world, first);
        const currentRound = fixture.openRound();
        expect(currentRound.generation).toBe(2);
        expect(currentRound.id).not.toBe(before.id);
        const [n] = await Promise.all([
          kit.context().waitForEvent("page"),
          button(kit, "新しいブラウザで続ける").click(),
        ]);
        await status(n, "この端末で復旧できました。");
        expect(fixture.publications()).toEqual([{ id: currentRound.id, seq: head + 1 }]);
      },
    );
  } finally {
    close();
  }
});

async function resendOldRevocation(world, kit) {
  let saved;
  await kit.route(repairControl, async (route) => {
    if (revoke(route.request())) {
      saved = route.request().postData();
      await route.abort("connectionfailed");
    } else {
      await route.continue();
    }
  });
  await kit
    .getByLabel("判定の見落としや不具合で、自分の端末も一覧に含まれることがあります。")
    .check();
  await kit.getByLabel("確定した失効は戻せません。失効させた端末は、後で登録し直せます。").check();
  const confirm = button(kit, "一覧の端末とキットを失効させる");
  await confirm.click();
  await status(kit, "失効をまだ確認できていません。");
  expect(saved).toEqual(expect.any(String));
  await kit.unroute(repairControl);

  await world.server.restart("shared");
  const [response] = await Promise.all([
    kit.waitForResponse(
      (reply) => reply.url().endsWith("/v1/sync/log-repair") && revoke(reply.request()),
    ),
    confirm.click(),
  ]);
  // Byte equality checks the old rules, consented targets and op_id together.
  expect(response.request().postData()).toBe(saved);
  expect(response.status()).toBe(409);
  await expect(kit.getByRole("alert")).toContainText(
    "別の端末登録と競合したか、既存の端末がこのブラウザに保存されています。",
  );
}
