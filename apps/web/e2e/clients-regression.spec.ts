/* oxlint-disable eslint/max-lines, eslint/max-lines-per-function, typescript/no-unsafe-type-assertion -- Playwright の試験: main の基準の順を、一つの試験に順に書く */
// 接続アプリのページ（`/clients`）の退行なしの基準（docs/ui-s6-plan.md 4.6・5.2.1 の 2・5、UI-S6a）。
//
// main の `/clients` で今できる順を、操作と止まる位置ごとの固定したシナリオにして、main の値を記録する。S6a の製品の
// 動作は main と同じ（`clientEnv()` は今の関数そのもの、通知の部品は今の DOM のまま）なので、ここで通る値が main の値。
// S6b はこの試験を変えずに通す。S6 で良くなる順だけ、期待を main の値以下に書き換え、その行に「S6 で減る」と書く。
//
// 処理は作り物（`routes/ui-harness/harness-clients.ts`）。見るものは、画面の側の値:
// - 関数の呼び出し（`calls`。作り物の関数ごとの回数）と、その順と引数の要約（`sent`）。
// - 切断の作り物の ID（`logoutIds`。保存した切断を続けたら同じ ID）。
// - 画面で見える行の状態（`cards`。カードの短い鍵と状態の札、終了した接続の折りたたみの中か）。
// - 画面の文（`main` の中の role=status・role=alert の文。空白は一つにまとめる）。
// 世代・許可の最終の値、権限ログの記録・異なる ID の確定・終了の要求は、本物の流れの結合試験
// （`client-regression.integration.spec.ts`）で見る（作り物の内部の状態は基準にしない。直し 1 の P2）。
//
// 待ち方（直し 1 の P3）: 各順は、その順で増えるはずの呼び出しが作り物に着いたことを `expect.poll` で確かめてから、
// 「一覧を更新する」が押せる（`busy` が解けた）のを待つ。
import { expect, test, type Locator, type Page } from "@playwright/test";
import { PAGE_BASELINE, type PageObserved } from "./clients-regression-baseline.ts";
import { useHarnessApp } from "./real-entry.ts";

const CONNECTED = "a1".repeat(32);
const BLOCKED = "b2".repeat(32);
const ENDING = "c3".repeat(32);

interface ClientsLog {
  calls: Record<string, number>;
  sent: string[];
  logoutIds: string[];
}

type Hook =
  | "hold"
  | "next"
  | "release"
  | "failList"
  | "failStorage"
  | "dropSavedLogout"
  | "settle"
  | "logoutResume";

async function hook(page: Page, name: Hook, ...args: string[]): Promise<void> {
  await page.evaluate(
    ([key, values]) => {
      const hooks = Reflect.get(globalThis, "rimeUiHarness") as Record<string, unknown>;
      const clients = hooks["clients"] as Record<string, (...values: string[]) => void>;
      clients[key]?.(...values);
    },
    [name, args] as const,
  );
}

function clientsLog(page: Page): Promise<ClientsLog> {
  return page.evaluate(() => {
    const hooks = Reflect.get(globalThis, "rimeUiHarness") as Record<string, unknown>;
    return (hooks["clients"] as { log: () => ClientsLog }).log();
  });
}

/**
 * 画面で見える行の状態: カードごとに「短い鍵 状態の札」。終了した接続（折りたたみの中）は「（終了）」を付ける。
 * 接続中のカードは、許可の要約（「確認なしで署名」「確認なしで許すこと」の値）を「 · 」の後に付ける（直し 2）。
 * S6b でカードの操作のボタンはシートへ移るが、札と置き場所は残る（docs/ui-s6-plan.md 1.1）。
 */
async function cards(page: Page): Promise<string[]> {
  const read = async (list: string, suffix: string): Promise<string[]> => {
    // 終了した接続は閉じた折りたたみの中にあり、読み上げの木には出ないので、DOM の属性で探す。
    const items = page.locator(`ul[aria-label="${list}"] > li.app-card`);
    return Promise.all(
      (await items.all()).map(async (item) => {
        const key = ((await item.locator(".ck").textContent()) ?? "").trim();
        const status = ((await item.getByTestId("status").textContent()) ?? "").trim();
        // 接続中のカードの許可の要約（版 2「確認なしで署名」・版 1「確認なしで許すこと」。+page.svelte の kv）。
        const granted = item
          .locator("p.kv")
          .filter({ hasText: /^\s*確認なしで(?:署名|許すこと)/u })
          .locator(".kv-val");
        const summary =
          (await granted.count()) === 0
            ? ""
            : ` · ${((await granted.textContent()) ?? "").replaceAll(/\s+/gu, " ").trim()}`;
        return `${key} ${status}${suffix}${summary}`;
      }),
    );
  };
  return [
    ...(await read("接続アプリの一覧", "")),
    ...(await read("終了した接続の一覧", "（終了）")),
  ];
}

function held(page: Page): Promise<number> {
  return page.evaluate(() => {
    const hooks = Reflect.get(globalThis, "rimeUiHarness") as Record<string, unknown>;
    return (hooks["clients"] as { held: () => number }).held();
  });
}

/** 画面の文（`main` の role=status・role=alert。表示の順）。 */
async function texts(page: Page): Promise<string[]> {
  const all = await page.getByRole("main").locator("[role=status], [role=alert]").allTextContents();
  return all.map((text) => text.replaceAll(/\s+/gu, " ").trim());
}

function card(page: Page, client: string): Locator {
  return page.locator("li.app-card").filter({ hasText: `C ${client.slice(0, 8)}…` });
}

function button(scope: Page | Locator, name: string): Locator {
  return scope.getByRole("button", { name, exact: true });
}

type Seeds = Omit<NonNullable<Parameters<typeof useHarnessApp>[1]["clients"]>, "shared">;

async function start(page: Page, shared: boolean, seeds: Seeds = {}): Promise<void> {
  await useHarnessApp(page, { phase: "ready", clients: { shared, ...seeds } });
  await page.goto("/clients");
  await loaded(page);
}

async function loaded(page: Page): Promise<void> {
  await expect(page.getByRole("heading", { level: 1, name: "接続アプリ" })).toBeVisible();
  await expect(card(page, CONNECTED)).toBeVisible();
  await expect(button(page, "一覧を更新する")).toBeEnabled();
}

/** 操作の後の、一覧の読み直しまで終わるのを待つ。 */
async function idle(page: Page): Promise<void> {
  await expect(button(page, "一覧を更新する")).toBeEnabled();
}

async function openPermissions(page: Page): Promise<Locator> {
  const target = card(page, CONNECTED);
  await button(target, "権限").click();
  const panel = target.getByRole("region", { name: "このアプリの権限" });
  await expect(panel).toBeVisible();
  return panel;
}

/** 照合する項目の、ひとつの順の後の値（`clients-regression-baseline.ts` の説明のとおり）。 */
type Observed = PageObserved;

function delta(
  before: ClientsLog,
  after: ClientsLog,
): Pick<Observed, "calls" | "sent"> & { logoutIds: string[] } {
  const calls: Record<string, number> = {};
  for (const [name, count] of Object.entries(after.calls)) {
    const added = count - (before.calls[name] ?? 0);
    if (added > 0) calls[name] = added;
  }
  return {
    calls,
    sent: after.sent.slice(before.sent.length),
    logoutIds: after.logoutIds.slice(before.logoutIds.length),
  };
}

/** その関数の呼び出しの数（作り物の記録）。 */
async function callsOf(page: Page, name: string): Promise<number> {
  return (await clientsLog(page)).calls[name] ?? 0;
}

/**
 * 一つの順を行い、その間の呼び出しと、その後の文を集める。`until` の関数の呼び出しが増えたこと（既定は、何かの
 * 呼び出しが増えたこと）を確かめてから、`busy` が解けるのを待つ。`quiet` は呼び出しの無い順。
 */
async function step(
  page: Page,
  action: () => Promise<void>,
  options: { cards?: boolean; ids?: boolean; until?: string; quiet?: boolean } = {},
): Promise<Observed> {
  const before = await clientsLog(page);
  await action();
  const { until } = options;
  if (until !== undefined)
    await expect.poll(() => callsOf(page, until)).toBeGreaterThan(before.calls[until] ?? 0);
  else if (options.quiet !== true)
    await expect
      .poll(async () => (await clientsLog(page)).sent.length)
      .toBeGreaterThan(before.sent.length);
  await idle(page);
  const { logoutIds, ...rest } = delta(before, await clientsLog(page));
  return {
    ...rest,
    texts: await texts(page),
    ...(options.ids === true ? { logoutIds } : {}),
    ...(options.cards === true ? { cards: await cards(page) } : {}),
  };
}

/** 前面に戻る（`visibilitychange`）。 */
async function foreground(page: Page): Promise<void> {
  await page.evaluate(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
}

/** 同期の通知（`rime-account` の `sync`）。 */
async function sync(page: Page): Promise<void> {
  await page.evaluate(() => {
    const channel = new BroadcastChannel("rime-account");
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel is same-origin
    channel.postMessage({ type: "sync" });
    channel.close();
  });
}

async function confirmLogout(page: Page, client: string): Promise<void> {
  const target = card(page, client);
  await button(target, "切断").click();
  await expect(target.getByRole("group", { name: "このアプリを切断しますか？" })).toBeVisible();
  await button(target, "切断する").click();
}

async function legacyEdit(page: Page, kinds: string): Promise<void> {
  const target = card(page, CONNECTED);
  const panel = target.getByRole("region", { name: "このアプリの権限" });
  if (!(await panel.isVisible())) await button(target, "権限").click();
  await button(target, "詳しく設定する").click();
  await target.getByLabel("署名を許す kind").fill(kinds);
  await button(target, "この権限にする").click();
}

test.describe("退行なしの基準（4.6 の M1〜M13。画面の側）", () => {
  test("M1 版 2: 各操作を一回押す（完了まで）", async ({ page }) => {
    await start(page, true);
    expect({
      ...(await step(page, async () => {}, { quiet: true })),
      cards: await cards(page),
    }).toEqual(PAGE_BASELINE["M1 shared open"]);
    let panel = await openPermissions(page);
    expect(
      await step(page, () => panel.getByRole("switch", { checked: false }).first().click()),
    ).toEqual(PAGE_BASELINE["M1 shared kind on"]);
    panel = card(page, CONNECTED).getByRole("region", { name: "このアプリの権限" });
    expect(
      await step(page, () => panel.getByRole("switch", { checked: true }).first().click()),
    ).toEqual(PAGE_BASELINE["M1 shared kind off"]);
    expect(
      await step(page, () =>
        panel
          .getByRole("button", { name: /」を取り消す$/u })
          .first()
          .click(),
      ),
    ).toEqual(PAGE_BASELINE["M1 shared revoke scope"]);
    expect(await step(page, () => button(panel, "範囲をまとめて取り消す").click())).toEqual(
      PAGE_BASELINE["M1 shared revoke range"],
    );
    expect(await step(page, () => button(panel, "すべての許可を取り消す").click())).toEqual(
      PAGE_BASELINE["M1 shared revoke all"],
    );
    expect(await step(page, () => button(panel, "ブロックする").click(), { cards: true })).toEqual(
      PAGE_BASELINE["M1 shared block"],
    );
    expect(
      await step(
        page,
        async () => {
          await button(card(page, BLOCKED), "ブロックを解除する").click();
          await button(card(page, BLOCKED), "解除して承認する").click();
        },
        { cards: true },
      ),
    ).toEqual(PAGE_BASELINE["M1 shared unblock"]);
    expect(
      await step(page, () => confirmLogout(page, BLOCKED), { cards: true, ids: true }),
    ).toEqual(PAGE_BASELINE["M1 shared logout"]);
  });

  test("M1 版 1: 詳しく設定する（広げる・減らす）・すべて取り消す・ブロック", async ({ page }) => {
    await start(page, false);
    expect(await step(page, () => legacyEdit(page, "1-20"), { cards: true })).toEqual(
      PAGE_BASELINE["M1 legacy widen"],
    );
    expect(await step(page, () => legacyEdit(page, "1-5"), { cards: true })).toEqual(
      PAGE_BASELINE["M1 legacy narrow"],
    );
    const panel = card(page, CONNECTED).getByRole("region", { name: "このアプリの権限" });
    if (!(await panel.isVisible())) await button(card(page, CONNECTED), "権限").click();
    expect(await step(page, () => button(panel, "すべての許可を取り消す").click())).toEqual(
      PAGE_BASELINE["M1 legacy revoke all"],
    );
    expect(await step(page, () => button(panel, "ブロックする").click(), { cards: true })).toEqual(
      PAGE_BASELINE["M1 legacy block"],
    );
  });

  test("M2: 送信中に同じボタンをもう一度押す（ブロック・切断・解除して承認する）", async ({
    page,
  }) => {
    await start(page, true);
    const panel = await openPermissions(page);
    await hook(page, "hold", "restrictClient");
    const blocking = await step(page, async () => {
      await button(panel, "ブロックする").click();
      await expect.poll(() => held(page)).toBe(1);
      await expect(button(panel, "ブロックする")).toBeDisabled();
      await button(panel, "ブロックする").click({ force: true });
      await hook(page, "release");
    });
    expect(blocking).toEqual(PAGE_BASELINE["M2 block pressed twice while sending"]);

    await hook(page, "hold", "unblockClient");
    expect(
      await step(page, async () => {
        await button(card(page, BLOCKED), "ブロックを解除する").click();
        await button(card(page, BLOCKED), "解除して承認する").click();
        await expect.poll(() => held(page)).toBe(1);
        await expect(button(card(page, BLOCKED), "解除して承認する")).toBeDisabled();
        await button(card(page, BLOCKED), "解除して承認する").click({ force: true });
        await hook(page, "release");
      }),
    ).toEqual(PAGE_BASELINE["M2 unblock pressed twice while sending"]);

    await hook(page, "hold", "logoutClient");
    expect(
      await step(
        page,
        async () => {
          await confirmLogout(page, BLOCKED);
          await expect.poll(() => held(page)).toBe(1);
          // 送信中は、確認が閉じ、行は「ログアウト中」。切断・切断する・切断を再試行するのどれも出ない（押せない）。
          const target = card(page, BLOCKED);
          await expect(target.getByTestId("status")).toHaveText("ログアウト中");
          await Promise.all(
            ["切断", "切断する", "切断を再試行する"].map((name) =>
              expect(button(target, name)).toHaveCount(0),
            ),
          );
          await hook(page, "release");
        },
        { ids: true },
      ),
    ).toEqual(PAGE_BASELINE["M2 logout pressed twice while sending"]);
  });

  test("M2: 送信中に「切断を再試行する」をもう一度押す（保存した切断の行）", async ({ page }) => {
    await start(page, true, { savedLogout: "failed" });
    await hook(page, "hold", "logoutClient");
    expect(
      await step(
        page,
        async () => {
          const target = card(page, ENDING);
          await button(target, "切断を再試行する").click();
          await expect.poll(() => held(page)).toBe(1);
          // 行は残るので、二度目を試みる。ボタンは押せず、呼び出しは増えない。
          await expect(button(target, "切断を再試行する")).toBeDisabled();
          await button(target, "切断を再試行する").click({ force: true });
          expect(await callsOf(page, "logoutClient")).toBe(1);
          await hook(page, "release");
        },
        { ids: true, cards: true },
      ),
    ).toEqual(PAGE_BASELINE["M2 retry logout pressed twice while sending"]);
  });

  test("M3: 送信を保留したまま別のルートへ移り、戻って同じ対象に同じ操作", async ({ page }) => {
    await start(page, true);
    let panel = await openPermissions(page);
    await hook(page, "hold", "restrictClient");
    const before = await clientsLog(page);
    await button(panel, "ブロックする").click();
    await expect.poll(() => held(page)).toBe(1);
    await page.getByRole("link", { name: "ホーム", exact: true }).click();
    await expect(page).toHaveURL(/\/$/u);
    await page.getByRole("link", { name: "アプリ", exact: true }).click();
    await loaded(page);
    panel = await openPermissions(page);
    await button(panel, "ブロックする").click();
    await expect.poll(() => held(page)).toBe(2);
    await hook(page, "release");
    await idle(page);
    const { logoutIds: _ids, ...rest } = delta(before, await clientsLog(page));
    expect({
      ...rest,
      texts: await texts(page),
      cards: await cards(page),
    }).toEqual(PAGE_BASELINE["M3 block held, away and back, block again"]);
  });

  test("M3: 切断を保留したまま別のルートへ移って戻る（戻ったページの再開は、切断のロックを待つ）", async ({
    page,
  }) => {
    await start(page, true);
    await hook(page, "hold", "logoutClient");
    const before = await clientsLog(page);
    await confirmLogout(page, CONNECTED);
    await expect.poll(() => held(page)).toBe(1);
    await page.getByRole("link", { name: "ホーム", exact: true }).click();
    await expect(page).toHaveURL(/\/$/u);
    await page.getByRole("link", { name: "アプリ", exact: true }).click();
    await expect(page.getByRole("heading", { level: 1, name: "接続アプリ" })).toBeVisible();
    // 戻ったページは保存した切断を再開し、前の切断が終わるまでロックを待つ（一覧はまだ読まない）。
    await expect
      .poll(() => callsOf(page, "resumeLogouts"))
      .toBe((before.calls["resumeLogouts"] ?? 0) + 1);
    const whileWaiting = {
      texts: await texts(page),
      refresh: await button(page, "一覧を更新する").isDisabled(),
      cards: await cards(page),
    };
    await hook(page, "release");
    await expect
      .poll(() => callsOf(page, "listClients"))
      .toBeGreaterThan(before.calls["listClients"] ?? 0);
    await idle(page);
    const { logoutIds, ...rest } = delta(before, await clientsLog(page));
    expect({
      ...rest,
      texts: await texts(page),
      logoutIds,
      cards: await cards(page),
      extra: { whileWaiting },
    }).toEqual(PAGE_BASELINE["M3 logout held, away and back, the new page waits for it"]);
  });

  test("M5: 送信の応答の前に再読み込み → 開き直して同じ対象に同じ操作", async ({ page }) => {
    await start(page, true);
    let panel = await openPermissions(page);
    await hook(page, "hold", "restrictClient");
    const first = await clientsLog(page);
    await button(panel, "ブロックする").click();
    await expect.poll(() => held(page)).toBe(1);
    const firstDocument = delta(first, await clientsLog(page));
    await page.reload();
    await loaded(page);
    const second = await clientsLog(page);
    panel = await openPermissions(page);
    const after = await step(page, () => button(panel, "ブロックする").click(), { cards: true });
    expect({
      ...after,
      extra: { firstDocument: firstDocument.calls, secondDocumentOpen: second.calls },
    }).toEqual(PAGE_BASELINE["M5 block, reload before the reply, block again"]);
  });

  test("M6: 送信が unavailable で終わった後、一覧を更新して同じ対象に同じ操作", async ({
    page,
  }) => {
    await start(page, true);
    const panel = await openPermissions(page);
    await hook(page, "next", "restrictClient", "unavailable");
    expect(await step(page, () => button(panel, "ブロックする").click(), { cards: true })).toEqual(
      PAGE_BASELINE["M6 block ends unavailable"],
    );
    expect(await step(page, () => button(page, "一覧を更新する").click())).toEqual(
      PAGE_BASELINE["M6 refresh the list"],
    );
    expect(await step(page, () => button(panel, "ブロックする").click(), { cards: true })).toEqual(
      PAGE_BASELINE["M6 block again"],
    );
  });

  test("M7: 承認し直しの待ち・単段の未確定を、続けるボタン・前面に戻る・同期の通知で再開", async ({
    page,
  }) => {
    await start(page, true);
    const panel = await openPermissions(page);
    await hook(page, "next", "revokeRange", "narrowed-paused-unsaved");
    expect(
      await step(page, () => button(panel, "範囲をまとめて取り消す").click(), { cards: true }),
    ).toEqual(PAGE_BASELINE["M7 revoke range paused (unsaved)"]);
    expect(await step(page, () => foreground(page), { until: "resumeApprovals" })).toEqual(
      PAGE_BASELINE["M7 back to the foreground while paused"],
    );
    expect(await step(page, () => sync(page), { until: "resumeApprovals" })).toEqual(
      PAGE_BASELINE["M7 sync message while paused"],
    );
    await hook(page, "settle");
    expect(
      await step(page, () => button(page, "承認し直しを続ける").click(), { cards: true }),
    ).toEqual(PAGE_BASELINE["M7 continue the re-approval"]);

    await hook(page, "next", "setSignKind", "single-unconfirmed-saved");
    expect(
      await step(page, () => panel.getByRole("switch", { checked: false }).first().click()),
    ).toEqual(PAGE_BASELINE["M7 kind on unconfirmed (saved)"]);
    await hook(page, "settle");
    expect(await step(page, () => button(page, "この操作を続ける").click())).toEqual(
      PAGE_BASELINE["M7 continue the single operation"],
    );

    await hook(page, "next", "setSignKind", "cancel-pending-unsaved");
    expect(
      await step(page, () => panel.getByRole("switch", { checked: false }).first().click()),
    ).toEqual(PAGE_BASELINE["M7 kind on cancelling (unsaved)"]);
    await hook(page, "settle", "stopped");
    expect(await step(page, () => button(page, "取り消しを続ける").click())).toEqual(
      PAGE_BASELINE["M7 continue the cancel"],
    );
  });

  test("M9 と 5.2.1 の 1: 保存した切断の「切断を再試行する」（保存あり＝同じ ID・保存なし＝新しい ID）", async ({
    page,
  }) => {
    await start(page, true, { savedLogout: "failed" });
    expect(
      await step(page, () => button(card(page, ENDING), "切断を再試行する").click(), {
        ids: true,
        cards: true,
      }),
    ).toEqual(PAGE_BASELINE["M9 retry the saved logout of the ending row"]);
    await hook(page, "next", "logoutClient", "unavailable");
    expect(
      await step(page, () => confirmLogout(page, CONNECTED), { ids: true, cards: true }),
    ).toEqual(PAGE_BASELINE["M9 logout ends unavailable"]);
    await hook(page, "next", "logoutClient", "unavailable");
    expect(
      await step(page, () => button(card(page, CONNECTED), "切断を再試行する").click(), {
        ids: true,
        cards: true,
      }),
    ).toEqual(PAGE_BASELINE["M9 retry with the saved copy (same ID)"]);
    await hook(page, "dropSavedLogout", CONNECTED);
    expect(
      await step(page, () => button(card(page, CONNECTED), "切断を再試行する").click(), {
        ids: true,
        cards: true,
      }),
    ).toEqual(PAGE_BASELINE["M9 retry after the saved copy is gone (new ID)"]);
  });

  test("M9: 切断が止まった（LogoutStopped）後の「切断を再試行する」", async ({ page }) => {
    await start(page, true);
    await hook(page, "next", "logoutClient", "logout-stopped");
    expect(
      await step(page, () => confirmLogout(page, CONNECTED), { ids: true, cards: true }),
    ).toEqual(PAGE_BASELINE["M9 logout stopped"]);
    expect(
      await step(page, () => button(card(page, CONNECTED), "切断を再試行する").click(), {
        ids: true,
        cards: true,
      }),
    ).toEqual(PAGE_BASELINE["M9 retry after a stop"]);
  });

  test("M12: 一覧の取得に失敗した後の操作", async ({ page }) => {
    await start(page, true);
    const panel = await openPermissions(page);
    await hook(page, "failList");
    expect(await step(page, () => button(page, "一覧を更新する").click())).toEqual(
      PAGE_BASELINE["M12 refresh fails"],
    );
    expect(await step(page, () => button(panel, "ブロックする").click(), { cards: true })).toEqual(
      PAGE_BASELINE["M12 block after the failure"],
    );
  });

  test("M13: 保存を読めない間の再開と操作", async ({ page }) => {
    await start(page, true);
    const panel = await openPermissions(page);
    await hook(page, "failStorage");
    expect(await step(page, () => button(page, "一覧を更新する").click())).toEqual(
      PAGE_BASELINE["M13 refresh with unreadable storage"],
    );
    expect(await step(page, () => button(panel, "すべての許可を取り消す").click())).toEqual(
      PAGE_BASELINE["M13 revoke all with unreadable storage"],
    );
  });

  test("M7・M9: 保存した承認・解除・切断を、起動で再開する（再開を止めて解く → 確定）", async ({
    page,
  }) => {
    await useHarnessApp(page, {
      phase: "ready",
      clients: {
        shared: true,
        savedApprovals: ["narrowing", "single"],
        resume: "ok",
        savedLogout: "completed",
        holdResume: true,
      },
    });
    await page.goto("/clients");
    await expect(page.getByRole("heading", { level: 1, name: "接続アプリ" })).toBeVisible();
    // 起動の再開の途中（一覧はまだ読まない）。
    await expect.poll(() => held(page)).toBe(1);
    const whileHeld = { texts: await texts(page), log: await clientsLog(page) };
    await hook(page, "release");
    await expect.poll(() => callsOf(page, "listClients")).toBe(1);
    await idle(page);
    const log = await clientsLog(page);
    expect({
      calls: log.calls,
      sent: log.sent,
      texts: await texts(page),
      cards: await cards(page),
      extra: { whileHeld },
    }).toEqual(PAGE_BASELINE["M7/M9 boot resumes saved operations, held then confirmed"]);
  });

  test("M7・M9: 起動の再開が決まらない → 前面に戻る → 同期の通知で確定（同じ操作を再開する）", async ({
    page,
  }) => {
    await useHarnessApp(page, {
      phase: "ready",
      clients: {
        shared: true,
        savedApprovals: ["narrowing", "single"],
        resume: "pending",
        savedLogout: "failed",
      },
    });
    await page.goto("/clients");
    await loaded(page);
    const log = await clientsLog(page);
    expect({
      calls: log.calls,
      sent: log.sent,
      texts: await texts(page),
      cards: await cards(page),
    }).toEqual(PAGE_BASELINE["M7/M9 boot resume stays unsettled"]);
    expect(
      await step(page, () => foreground(page), { until: "resumeApprovals", cards: true }),
    ).toEqual(PAGE_BASELINE["M7/M9 foreground resumes the same operations, still unsettled"]);
    await hook(page, "settle");
    await hook(page, "logoutResume", "completed");
    expect(await step(page, () => sync(page), { until: "resumeApprovals", cards: true })).toEqual(
      PAGE_BASELINE["M7/M9 sync resumes the same operations and confirms them"],
    );
  });
});
