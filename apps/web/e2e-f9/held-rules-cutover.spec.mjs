/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-member-access, typescript/no-unsafe-call, typescript/no-unsafe-argument -- Standalone Chromium fixture uses Playwright and SQLite values. */
import { expect } from "@playwright/test";
import { currentSyncRules, knownSyncRules } from "../../../packages/api-types/src/sync-rules.ts";
import { stage, test } from "../e2e-i6/flow.mjs";
import {
  CONFIRM_TARGETS,
  beginAndRevoke,
  button,
  holdPastDeadline,
  incident,
  interruptPublication,
  kitPage,
  status,
} from "./hold-support.mjs";
import { readDeviceSecret, writer } from "./writer.mjs";

const CONTROL = "**/v1/sync/log-repair";
const TAKEOVER = "この回を中止して、このキットで復旧を始める";
const CHECK = "今の回を確かめる";
const UNCONFIRMED = "この回の状態を、まだ確認できていません。";
const UPDATE = "アプリを更新してからもう一度お試しください。";

/** @param {import("@playwright/test").Request} request */
const isControl = (request) =>
  request.method() === "POST" && request.url().endsWith("/v1/sync/log-repair");
/** @param {import("@playwright/test").Request} request */
const isInquiry = (request) =>
  isControl(request) &&
  request.postDataJSON()?.action === "begin" &&
  request.postDataJSON()?.generation === 0;
/** @param {import("@playwright/test").Response} response */
const isRulesReply = (response) =>
  response.request().method() === "GET" && response.url().endsWith("/v1/server");

// oxlint-disable-next-line eslint/max-lines-per-function -- The same store and Kit page span both releases.
test("a held round stays unconfirmed when its deadline inquiry crosses the PR 4 rules cutover", async ({
  world,
}) => {
  const oldServer = process.env["RIME_F9_PRE_DEFAULT_SERVER"];
  const oldWeb = process.env["RIME_F9_PRE_DEFAULT_WEB"];
  const oldKit = process.env["RIME_F9_PRE_DEFAULT_KIT"];
  const oldWasm = process.env["RIME_F9_PRE_DEFAULT_WASM"];
  if (
    oldServer === undefined ||
    oldWeb === undefined ||
    oldKit === undefined ||
    oldWasm === undefined
  )
    throw new Error("expected the pre-default release from test-f9-rb.sh");
  await world.server.restart("shared", oldServer);
  await world.server.serveBuilds("shared", oldWeb, oldKit);

  let previousRule;
  const current = currentSyncRules();
  const { first, second, db, fixture, close } = await incident(world, {
    async writeIncident(_author, page) {
      const historical = await writer(await readDeviceSecret(page), oldWasm);
      try {
        const previous = await historical.call("GET", "/v1/server");
        previousRule = previous.rules_id;
        expect(previousRule).not.toBe(current.rules_id);
        expect(knownSyncRules(previousRule)?.series).toBe(current.series);
        await historical.appendMarked(Uint8Array.of(0x7b), previousRule);
        await historical.appendMarked(Uint8Array.of(0x7b), previousRule);
      } finally {
        historical.free();
      }
    },
  });
  try {
    const starter = await beginAndRevoke(world, first);
    const other = await kitPage(world, second);
    await button(other, "復旧を始める").click();
    await expect(button(other, TAKEOVER)).toBeEnabled();

    const popup = await interruptPublication(starter, fixture);
    await holdPastDeadline(fixture);
    await popup.close();
    const held = fixture.openRound();
    const head = fixture.head();
    const devices = db.devices();
    expect(held.generation).toBe(1);
    let posts = 0;
    other.on("request", (request) => {
      if (isControl(request)) posts += 1;
    });

    await stage("the signed old inquiry passes through to the new server unchanged", async () => {
      await inquireAcrossRelease(world, other, previousRule, head);
      expect(posts).toBe(1);
      await status(other, UNCONFIRMED);
      await expect(button(other, CHECK)).toBeEnabled();
      const repair = other.getByRole("region", { name: "権限ログの復旧", exact: true });
      await expect(repair.getByRole("button")).toHaveText([CHECK]);
      await expect(other.getByText("この回は終了しました。", { exact: false })).toHaveCount(0);
      await expect(other.getByText(CONFIRM_TARGETS, { exact: false })).toHaveCount(0);
    });

    await stage(
      "a fresh GET sees the new rules and offers the existing update guidance",
      async () => {
        // No automatic follow-up: the old Kit would see the new rules and leave the check screen.
        await other.clock.fastForward("30:01");
        await expect(button(other, CHECK)).toBeEnabled();
        const [reply] = await Promise.all([
          other.waitForResponse(isRulesReply),
          button(other, CHECK).click(),
        ]);
        expect((await reply.json()).rules_id).toBe(current.rules_id);
        await expect(other.getByText(UPDATE, { exact: false })).toBeVisible();
        expect(posts).toBe(1);
        expect(fixture.openRound()).toEqual(held);
        expect(fixture.held()).toBe(true);
        expect(fixture.head()).toBe(head);
        expect(fixture.publications()).toEqual([]);
        expect(db.devices()).toEqual(devices);
      },
    );
  } finally {
    close();
  }
});

/** @param {import("@playwright/test").Page} page */
async function inquireAcrossRelease(world, page, previousRule, head) {
  /** @param {import("@playwright/test").Route} route */
  const switchRelease = async (route) => {
    if (isInquiry(route.request())) await world.server.restart("default");
    await route.continue();
  };
  await page.route(CONTROL, switchRelease);
  const [rules, reply] = await Promise.all([
    page.waitForResponse(isRulesReply),
    page.waitForResponse((response) => isInquiry(response.request())),
    page.clock.fastForward("30:00"),
  ]);
  await page.unroute(CONTROL, switchRelease);
  expect(rules.ok()).toBe(true);
  expect((await rules.json()).rules_id).toBe(previousRule);
  expect(reply.status()).toBe(409);
  expect(reply.request().postDataJSON()).toMatchObject({
    generation: 0,
    range: { rules_id: previousRule, head: { seq: head } },
  });
}
