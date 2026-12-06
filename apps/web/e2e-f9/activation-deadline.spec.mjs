/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-member-access, typescript/no-unsafe-call, typescript/no-unsafe-argument, typescript/no-unsafe-return, typescript/strict-boolean-expressions -- Standalone Chromium fixture uses Playwright and SQLite values. */
// A real kit deadline between N's two saves produces the reshare conflict fixed in #167.
import { expect } from "@playwright/test";
import { test } from "../e2e-i6/flow.mjs";
import { CANCELLED, beginAndRevoke, button, incident, status } from "./hold-support.mjs";

async function openBrowser(kit) {
  const [browser] = await Promise.all([
    kit.context().waitForEvent("page"),
    button(kit, "新しいブラウザで続ける").click(),
  ]);
  return browser;
}

async function watchSaves(kit, beforeSave) {
  const replies = [];
  await kit.context().route("**/v1/enrollments/*/messages", async (route) => {
    if (route.request().postDataJSON()?.step !== "storage_check") {
      await route.continue();
      return;
    }
    beforeSave(replies.length);
    const response = await route.fetch();
    replies.push(response.status());
    await route.fulfill({ response });
  });
  return replies;
}

test("a 409 on N's signer save retains the user pair and publishes in the same round", async ({
  world,
}) => {
  const {
    first,
    spares: [spare],
    db,
    fixture,
    close,
  } = await incident(world, { reservedKits: 1 });
  try {
    const kit = await beginAndRevoke(world, first);
    const round = fixture.openRound();
    expect(round.generation).toBe(1);
    const head = fixture.head();
    let user;
    let roundBeforeRetry;
    const replies = await watchSaves(kit, (previous) => {
      if (previous === 1) {
        const recipient = db.devices().find(({ name }) => name === "Recovered browser");
        user = { key: recipient.key, pairs: fixture.activePairs(recipient.key) };
        fixture.expireKit(spare, Math.floor(Date.now() / 1000) - 1);
      }
      if (previous === 2) roundBeforeRetry = fixture.openRound();
    });

    const browser = await openBrowser(kit);
    await status(browser, "この端末で復旧できました。");
    expect(replies).toEqual([200, 409, 200]);
    expect(roundBeforeRetry).toEqual(round);
    expect(user.pairs).toEqual([{ purpose: "user", pair: expect.any(String) }]);
    expect(fixture.activePairs(user.key)).toEqual([
      { purpose: "signer", pair: expect.any(String) },
      ...user.pairs,
    ]);
    expect(db.devices().find(({ key }) => key === spare)?.state).toBe("revoked");
    expect(db.devices().find(({ key }) => key === user.key)?.state).toBe("active");
    expect(fixture.publications()).toEqual([{ id: round.id, seq: head + 1 }]);
    expect(fixture.openGeneration()).toBeUndefined();
  } finally {
    close();
  }
});

test("the third activation conflict cancels the round and the same browser can register a new N", async ({
  world,
}) => {
  const { first, spares, db, fixture, close } = await incident(world, { reservedKits: 3 });
  try {
    const kit = await beginAndRevoke(world, first);
    const firstRound = fixture.openRound();
    const head = fixture.head();
    const replies = await watchSaves(kit, (previous) => {
      const due = spares[previous - 1];
      if (due !== undefined) fixture.expireKit(due, Math.floor(Date.now() / 1000) - 1);
    });

    const old = await openBrowser(kit);
    await status(kit, CANCELLED);
    await status(old, "このブラウザでの登録の手続きは片付けました。");
    expect(replies).toEqual([200, 409, 409, 409]);
    const previous = db.devices().find(({ name }) => name === "Recovered browser");
    expect(previous.state).toBe("revoked");
    expect(fixture.activePairs(previous.key)).toEqual([]);
    expect(fixture.publications()).toEqual([]);

    await button(kit, "このキットで復旧を始める").click();
    await status(kit, "一覧の端末とキットを失効させます。");
    const nextRound = fixture.openRound();
    expect(nextRound.generation).toBe(2);
    expect(nextRound.id).not.toBe(firstRound.id);
    await kit
      .getByLabel("判定の見落としや不具合で、自分の端末も一覧に含まれることがあります。")
      .check();
    await kit
      .getByLabel("確定した失効は戻せません。失効させた端末は、後で登録し直せます。")
      .check();
    await button(kit, "一覧の端末とキットを失効させる").click();
    await status(kit, "一覧の失効を確認しました。");
    const fresh = await openBrowser(kit);
    await status(fresh, "この端末で復旧できました。");
    expect(replies).toEqual([200, 409, 409, 409, 200, 200]);
    const active = db
      .devices()
      .find(({ name, state }) => name === "Recovered browser" && state === "active");
    expect(active.key).not.toBe(previous.key);
    expect(fixture.publications()).toEqual([{ id: nextRound.id, seq: head + 1 }]);
  } finally {
    close();
  }
});
