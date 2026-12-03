/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-member-access, typescript/no-unsafe-call, typescript/no-unsafe-argument, typescript/no-unsafe-return, typescript/strict-boolean-expressions -- Standalone Chromium fixture uses Playwright and SQLite values. */
import { expect } from "@playwright/test";
import { test } from "../e2e-i6/flow.mjs";
import {
  beginAndRevoke,
  button,
  countCancels,
  incident,
  kitPage,
  status,
} from "./hold-support.mjs";
import { readDeviceSecret, writer } from "./writer.mjs";

const TARGETS = "一覧の端末とキットを失効させます。";
const SAVED = "この端末で復旧できました。";

for (const reserveAfterX of [false, true]) {
  test(`a valid kit's reservation is removed at begin (${reserveAfterX ? "X then reservation" : "reservation then X"})`, async ({
    world,
  }) => {
    const {
      second,
      spares: [key],
      db,
      fixture,
      close,
    } = await incident(world, {
      reservedKits: 1,
      reserveAfterX,
    });
    try {
      const kit = await kitPage(world, second);
      await status(kit, "使えなくなる予定です。");
      expect(db.devices().find((device) => device.key === key)?.state).toBe("revocation_pending");
      await button(kit, "復旧を始める").click();
      await status(kit, TARGETS);
      expect(fixture.openGeneration()).toBe(1);
      expect(db.devices().find((device) => device.key === key)?.state).toBe("active");
      await expect(kit.getByText("使えなくなる予定です。", { exact: false })).toHaveCount(0);
    } finally {
      close();
    }
  });
}

test("an expired occupation gives another kit a new round and the old screen cannot cancel it", async ({
  world,
}) => {
  const { first, second, fixture, close } = await incident(world);
  try {
    const stale = await kitPage(world, first);
    await button(stale, "復旧を始める").click();
    await status(stale, TARGETS);
    const firstRound = fixture.openRound();
    expect(firstRound.generation).toBe(1);
    fixture.expireRound(1);

    const fresh = await kitPage(world, second);
    await button(fresh, "復旧を始める").click();
    await status(fresh, TARGETS);
    const secondRound = fixture.openRound();
    expect(secondRound.generation).toBe(2);
    expect(secondRound.id).not.toBe(firstRound.id);

    const cancelled = countCancels(stale);
    await button(stale, "中止する").click();
    await status(stale, "別のキットでアカウントの復旧が進行中です。");
    expect(cancelled()).toBe(0);
    expect(fixture.openRound()).toEqual(secondRound);
  } finally {
    close();
  }
});

test("begin cannot undo a reservation whose deadline has arrived", async ({ world }) => {
  const {
    first,
    second,
    spares: [expiring],
    db,
    fixture,
    close,
  } = await incident(world, { reservedKits: 1 });
  try {
    const original = await kitPage(world, second);
    await status(original, "使えなくなる予定です。");
    fixture.expireKit(expiring, Math.floor(Date.now() / 1000) - 1);
    await button(original, "復旧を始める").click();
    await expect(original.getByRole("alert")).toBeVisible();
    expect(fixture.openRound()).toBeUndefined();

    const eligible = await kitPage(world, first);
    await button(eligible, "復旧を始める").click();
    await status(eligible, TARGETS);
    expect(db.devices().find(({ key }) => key === expiring)?.state).toBe("revoked");
    expect(fixture.openGeneration()).toBe(1);
  } finally {
    close();
  }
});

for (const [reason, replacement] of [
  ["an ordinary reservation", false],
  ["a replaced kit", true],
])
  test(`the comparison rebuilds staged wraps after a deadline from ${reason}`, async ({
    world,
  }) => {
    await publishAfterDeadline(world, replacement);
  });

async function publishAfterDeadline(world, replacement) {
  const {
    first,
    second,
    spares: [reserved],
    db,
    fixture,
    close,
  } = await incident(world, { reservedKits: replacement ? 0 : 1 });
  try {
    const spare = replacement ? db.devices().find(({ kit }) => kit !== null)?.key : reserved;
    expect(db.devices().find(({ key }) => key === spare)?.state).toBe("revocation_pending");
    const kit = await beginAndRevoke(world, replacement ? second : first);
    const pinned = fixture.openRound();
    const head = fixture.head();
    const posts = [];
    await kit.context().route("**/v1/sync/epochs", async (route) => {
      if (route.request().method() !== "POST") {
        await route.continue();
        return;
      }
      const round = fixture.openRound();
      if (posts.length === 0) fixture.expireKit(spare, Math.floor(Date.now() / 1000) - 1);
      const response = await route.fetch();
      posts.push({
        candidate: route.request().postDataJSON().candidate,
        round,
        status: response.status(),
      });
      await route.fulfill({ response });
    });
    const [n] = await Promise.all([
      kit.context().waitForEvent("page"),
      button(kit, "新しいブラウザで続ける").click(),
    ]);
    await status(n, SAVED);
    expect(posts.map(({ status: code }) => code)).toEqual([409, 200]);
    expect(posts.map(({ round }) => round)).toEqual([pinned, pinned]);
    expect(posts[0].candidate).not.toBe(posts[1].candidate);
    expect(db.devices().find(({ key }) => key === spare)?.state).toBe("revoked");
    expect(fixture.publications()).toEqual([{ id: pinned.id, seq: head + 1 }]);
    await expectOnlyRecoveredWrap(n, head + 1);
  } finally {
    close();
  }
}

async function expectOnlyRecoveredWrap(page, seq) {
  const recovered = await writer(await readDeviceSecret(page));
  try {
    const { wraps } = await recovered.call("GET", `/v1/sync/checkpoints/${seq}/wraps`);
    expect(wraps.map(({ recipient_key: key }) => key)).toEqual([recovered.key]);
  } finally {
    recovered.free();
  }
}
