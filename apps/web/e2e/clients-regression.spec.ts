/* oxlint-disable eslint/max-lines, eslint/max-lines-per-function, typescript/no-unsafe-type-assertion -- Playwright の試験: main の基準の順を、一つの試験に順に書く */
// 接続アプリのページ（`/clients`）の退行なしの基準（docs/ui-s6-plan.md 4.6・5.2.1 の 2・5、UI-S6a）。
//
// main の `/clients` で今できる順を、操作と止まる位置ごとの固定したシナリオにして、main の値を記録する。S6a の製品の
// 動作は main と同じ（`clientEnv()` は今の関数そのもの、通知の部品は今の DOM のまま）なので、ここで通る値が main の値。
// S6b はこの試験の値を変えずに通す。S6 で良くなる順だけ、期待を main の値以下に書き換え、その行に「S6 で減る」と書く。
// UI-S6b（L121 の N2）: 手順だけをシートへ移した（カードの「権限」はシートを開き、操作・確かめの窓はシートの上）。
// 後ろの「一覧を更新する」はシートを閉じてから押す。画面の文は、`main` と開いているシートの両方から読む。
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
import {
  expected,
  PAGE_BASELINE,
  PAGE_S6B,
  type PageObserved,
} from "./clients-regression-baseline.ts";
import {
  BLOCKED,
  block,
  button,
  callsOf,
  card,
  clientSheet,
  clientsLog,
  closeClientSheet,
  confirmLogout,
  CONNECTED,
  ENDING,
  foreground,
  held,
  hook,
  idle,
  loaded,
  markCount,
  openClient,
  start,
  sync,
  texts,
  type ClientsLog,
} from "./clients-support.ts";
import { useHarnessApp } from "./real-entry.ts";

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

async function openPermissions(page: Page): Promise<Locator> {
  // UI-S6b: 権限の欄は、カードの「権限」で開くシートの中（docs/ui-s6-plan.md 1.1）。
  const sheet = await openClient(page, CONNECTED);
  const panel = sheet.getByRole("region", { name: "このアプリの権限" });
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

async function legacyEdit(page: Page, kinds: string): Promise<void> {
  const sheet = await openClient(page, CONNECTED);
  await button(sheet, "詳しく設定する").click();
  await sheet.getByLabel("署名を許す kind").fill(kinds);
  await button(sheet, "この権限にする").click();
}

/** 開いている確かめの窓の数。 */
function confirmWindowCount(page: Page): Promise<number> {
  return page.getByRole("alertdialog").count();
}

/** 後ろの「一覧を更新する」を押す（シートを開いていたら、先に閉じる。シートは後ろのページを操作させない）。 */
async function refresh(page: Page): Promise<void> {
  await closeClientSheet(page);
  await button(page, "一覧を更新する").click();
}

test.describe("退行なしの基準（4.6 の M1〜M13。画面の側）", () => {
  test("M1 版 2: 各操作を一回押す（完了まで）", async ({ page }) => {
    await start(page, true);
    expect({
      ...(await step(page, async () => {}, { quiet: true })),
      cards: await cards(page),
    }).toEqual(expected("M1 shared open"));
    let panel = await openPermissions(page);
    expect(
      await step(page, () => panel.getByRole("switch", { checked: false }).first().click()),
    ).toEqual(expected("M1 shared kind on"));
    panel = clientSheet(page).getByRole("region", { name: "このアプリの権限" });
    expect(
      await step(page, () => panel.getByRole("switch", { checked: true }).first().click()),
    ).toEqual(expected("M1 shared kind off"));
    expect(
      await step(page, () =>
        panel
          .getByRole("button", { name: /」を取り消す$/u })
          .first()
          .click(),
      ),
    ).toEqual(expected("M1 shared revoke scope"));
    expect(await step(page, () => button(panel, "範囲をまとめて取り消す").click())).toEqual(
      expected("M1 shared revoke range"),
    );
    expect(await step(page, () => button(panel, "すべての許可を取り消す").click())).toEqual(
      expected("M1 shared revoke all"),
    );
    expect(await step(page, () => block(page, panel), { cards: true })).toEqual(
      expected("M1 shared block"),
    );
    expect(
      await step(
        page,
        async () => {
          // ブロック中の行の「ブロックを解除する」は、解除の欄を開いたシートを出す（docs/ui-s6-plan.md 1.2）。
          const sheet = await openClient(page, BLOCKED);
          await button(sheet, "解除して承認する").click();
        },
        { cards: true },
      ),
    ).toEqual(expected("M1 shared unblock"));
    expect(
      await step(page, () => confirmLogout(page, BLOCKED), { cards: true, ids: true }),
    ).toEqual(expected("M1 shared logout"));
  });

  test("M1 版 1: 詳しく設定する（広げる・減らす）・すべて取り消す・ブロック", async ({ page }) => {
    await start(page, false);
    expect(await step(page, () => legacyEdit(page, "1-20"), { cards: true })).toEqual(
      expected("M1 legacy widen"),
    );
    expect(await step(page, () => legacyEdit(page, "1-5"), { cards: true })).toEqual(
      expected("M1 legacy narrow"),
    );
    const panel = await openPermissions(page);
    expect(await step(page, () => button(panel, "すべての許可を取り消す").click())).toEqual(
      expected("M1 legacy revoke all"),
    );
    expect(await step(page, () => block(page, panel), { cards: true })).toEqual(
      expected("M1 legacy block"),
    );
  });

  test("M2: 送信中に同じボタンをもう一度押す（ブロック・切断・解除して承認する）", async ({
    page,
  }) => {
    await start(page, true);
    const panel = await openPermissions(page);
    await hook(page, "hold", "restrictClient");
    const blocking = await step(page, async () => {
      await block(page, panel);
      await expect.poll(() => held(page)).toBe(1);
      await expect(button(panel, "ブロックする")).toBeDisabled();
      await button(panel, "ブロックする").click({ force: true });
      await hook(page, "release");
    });
    expect(blocking).toEqual(expected("M2 block pressed twice while sending"));

    await hook(page, "hold", "unblockClient");
    expect(
      await step(page, async () => {
        const sheet = await openClient(page, BLOCKED);
        await button(sheet, "解除して承認する").click();
        await expect.poll(() => held(page)).toBe(1);
        await expect(button(sheet, "解除して承認する")).toBeDisabled();
        await button(sheet, "解除して承認する").click({ force: true });
        await hook(page, "release");
      }),
    ).toEqual(expected("M2 unblock pressed twice while sending"));

    await hook(page, "hold", "logoutClient");
    expect(
      await step(
        page,
        async () => {
          await confirmLogout(page, BLOCKED);
          await expect.poll(() => held(page)).toBe(1);
          // 送信中は、確認が閉じ、行は「ログアウト中」。切断・切断する・切断を再試行するのどれも出ない（押せない）。
          await expect(card(page, BLOCKED).getByTestId("status")).toHaveText("ログアウト中");
          await expect(confirmWindowCount(page)).resolves.toBe(0);
          await Promise.all(
            ["切断", "切断する", "切断を再試行する"].map((name) =>
              expect(button(clientSheet(page), name)).toHaveCount(0),
            ),
          );
          await hook(page, "release");
        },
        { ids: true },
      ),
    ).toEqual(expected("M2 logout pressed twice while sending"));
  });

  test("M2: 送信中に「切断を再試行する」をもう一度押す（保存した切断の行）", async ({ page }) => {
    await start(page, true, { savedLogout: "failed" });
    await hook(page, "hold", "logoutClient");
    expect(
      await step(
        page,
        async () => {
          const target = await openClient(page, ENDING);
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
    ).toEqual(expected("M2 retry logout pressed twice while sending"));
  });

  test("M3: 送信を保留したまま別のルートへ移り、戻って同じ対象に同じ操作", async ({ page }) => {
    await start(page, true);
    let panel = await openPermissions(page);
    await hook(page, "hold", "restrictClient");
    const before = await clientsLog(page);
    await block(page, panel);
    await expect.poll(() => held(page)).toBe(1);
    // 送信中（G-send）のシートは「閉じる…」の確かめの窓で閉じる（操作は止まらない）。後ろの下のタブで別のルートへ。
    await closeClientSheet(page);
    await page.getByRole("link", { name: "ホーム", exact: true }).click();
    await expect(page).toHaveURL(/\/$/u);
    await page.getByRole("link", { name: "アプリ", exact: true }).click();
    await loaded(page);
    panel = await openPermissions(page);
    // S6 で減る（2.3 の 1）: 同じ文書の表に前の (C) が走っているので、送らずに一行（S6a: 二回目も送り、held 2）。
    await block(page, panel);
    await expect(
      clientSheet(page).getByText(
        "このアプリへの前の操作を、この画面でまだ送っています。終わるまで待ってください。",
      ),
    ).toBeVisible();
    expect(await held(page)).toBe(1);
    await hook(page, "release");
    // 復帰した画面の busy とは別に、元の区間の完了後の一覧取得を待つ。
    await expect
      .poll(() => callsOf(page, "listClients"))
      .toBe((before.calls["listClients"] ?? 0) + 2);
    await idle(page);
    const { logoutIds: _ids, ...rest } = delta(before, await clientsLog(page));
    expect({
      ...rest,
      texts: await texts(page),
      cards: await cards(page),
    }).toEqual(expected("M3 block held, away and back, block again"));
  });

  test("M3: 切断を保留したまま別のルートへ移って戻る（戻ったページの再開は、切断のロックを待つ）", async ({
    page,
  }) => {
    await start(page, true);
    await hook(page, "hold", "logoutClient");
    const before = await clientsLog(page);
    await confirmLogout(page, CONNECTED);
    await expect.poll(() => held(page)).toBe(1);
    await closeClientSheet(page);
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
    // 切断の完了の後の一覧取得は二つ: 前のページの操作の finally と、戻ったページの再開（ロックを待ってから読む）。
    // 二つは別のページの並行した続きで、順が決まっていない（戻ったページが先に読み終え、「一覧を更新する」が
    // 押せるようになった後に、前のページの読み直しが来ることがある）。ボタンの状態では二つ目を待てないので、
    // 呼び出しの数そのものを待つ（上の M3 のブロックと同じ）。
    await expect
      .poll(() => callsOf(page, "listClients"))
      .toBe((before.calls["listClients"] ?? 0) + 2);
    await idle(page);
    const { logoutIds, ...rest } = delta(before, await clientsLog(page));
    expect({
      ...rest,
      texts: await texts(page),
      logoutIds,
      cards: await cards(page),
      extra: { whileWaiting },
    }).toEqual(expected("M3 logout held, away and back, the new page waits for it"));
  });

  test("M5: 送信の応答の前に再読み込み → 開き直して同じ対象に同じ操作", async ({ page }) => {
    await start(page, true);
    let panel = await openPermissions(page);
    await hook(page, "hold", "restrictClient");
    const first = await clientsLog(page);
    await block(page, panel);
    await expect.poll(() => held(page)).toBe(1);
    const firstDocument = delta(first, await clientsLog(page));
    await page.reload();
    await closeClientSheet(page);
    await loaded(page);
    const second = await clientsLog(page);
    panel = await openPermissions(page);
    // S6 で減る（2.3 の 2）: 前の文書の追記の H が印に残り、応答が無いので送らない（S6a: 二回目も送った）。
    const after = await step(page, () => block(page, panel), { cards: true, quiet: true });
    expect({
      ...after,
      extra: { firstDocument: firstDocument.calls, secondDocumentOpen: second.calls },
    }).toEqual(expected("M5 block, reload before the reply, block again"));
  });

  test("M6: 送信が unavailable で終わった後、一覧を更新して同じ対象に同じ操作", async ({
    page,
  }) => {
    await start(page, true);
    const panel = await openPermissions(page);
    await hook(page, "next", "restrictClient", "unavailable");
    expect(await step(page, () => block(page, panel), { cards: true })).toEqual(
      expected("M6 block ends unavailable"),
    );
    expect(await step(page, () => refresh(page))).toEqual(expected("M6 refresh the list"));
    expect(
      await step(page, async () => block(page, await openPermissions(page)), { cards: true }),
    ).toEqual(expected("M6 block again"));
  });

  test("M7: 承認し直しの待ち・単段の未確定を、続けるボタン・前面に戻る・同期の通知で再開", async ({
    page,
  }) => {
    await start(page, true);
    const panel = await openPermissions(page);
    await hook(page, "next", "revokeRange", "narrowed-paused-unsaved");
    expect(
      await step(page, () => button(panel, "範囲をまとめて取り消す").click(), { cards: true }),
    ).toEqual(expected("M7 revoke range paused (unsaved)"));
    expect(await step(page, () => foreground(page), { until: "resumeApprovals" })).toEqual(
      expected("M7 back to the foreground while paused"),
    );
    expect(await step(page, () => sync(page), { until: "resumeApprovals" })).toEqual(
      expected("M7 sync message while paused"),
    );
    await hook(page, "settle");
    expect(
      await step(page, () => button(page, "承認し直しを続ける").click(), { cards: true }),
    ).toEqual(expected("M7 continue the re-approval"));

    await hook(page, "next", "setSignKind", "single-unconfirmed-saved");
    expect(
      await step(page, () => panel.getByRole("switch", { checked: false }).first().click()),
    ).toEqual(expected("M7 kind on unconfirmed (saved)"));
    await hook(page, "settle");
    expect(await step(page, () => button(page, "この操作を続ける").click())).toEqual(
      expected("M7 continue the single operation"),
    );

    await hook(page, "next", "setSignKind", "cancel-pending-unsaved");
    expect(
      await step(page, () => panel.getByRole("switch", { checked: false }).first().click()),
    ).toEqual(expected("M7 kind on cancelling (unsaved)"));
    await hook(page, "settle", "stopped");
    expect(await step(page, () => button(page, "取り消しを続ける").click())).toEqual(
      expected("M7 continue the cancel"),
    );
  });

  test("M9 と 5.2.1 の 1: 保存した切断の「切断を再試行する」（保存あり＝同じ ID・保存なし＝新しい ID）", async ({
    page,
  }) => {
    await start(page, true, { savedLogout: "failed" });
    expect(
      await step(
        page,
        async () => button(await openClient(page, ENDING), "切断を再試行する").click(),
        { ids: true, cards: true },
      ),
    ).toEqual(expected("M9 retry the saved logout of the ending row"));
    await hook(page, "next", "logoutClient", "unavailable");
    expect(
      await step(page, () => confirmLogout(page, CONNECTED), { ids: true, cards: true }),
    ).toEqual(expected("M9 logout ends unavailable"));
    await hook(page, "next", "logoutClient", "unavailable");
    expect(
      await step(
        page,
        async () => button(await openClient(page, CONNECTED), "切断を再試行する").click(),
        { ids: true, cards: true },
      ),
    ).toEqual(expected("M9 retry with the saved copy (same ID)"));
    await hook(page, "dropSavedLogout", CONNECTED);
    expect(
      await step(
        page,
        async () => button(await openClient(page, CONNECTED), "切断を再試行する").click(),
        { ids: true, cards: true },
      ),
    ).toEqual(expected("M9 retry after the saved copy is gone (new ID)"));
  });

  test("M9: 切断が止まった（LogoutStopped）後の「切断を再試行する」", async ({ page }) => {
    await start(page, true);
    await hook(page, "next", "logoutClient", "logout-stopped");
    expect(
      await step(page, () => confirmLogout(page, CONNECTED), { ids: true, cards: true }),
    ).toEqual(expected("M9 logout stopped"));
    expect(
      await step(
        page,
        async () => button(await openClient(page, CONNECTED), "切断を再試行する").click(),
        { ids: true, cards: true },
      ),
    ).toEqual(expected("M9 retry after a stop"));
  });

  test("M12: 一覧の取得に失敗した後の操作", async ({ page }) => {
    await start(page, true);
    await hook(page, "failList");
    expect(await step(page, () => refresh(page))).toEqual(expected("M12 refresh fails"));
    expect(
      await step(page, async () => block(page, await openPermissions(page)), { cards: true }),
    ).toEqual(expected("M12 block after the failure"));
  });

  test("M13: 保存を読めない間の再開と操作", async ({ page }) => {
    await start(page, true);
    await hook(page, "failStorage");
    expect(await step(page, () => refresh(page))).toEqual(
      expected("M13 refresh with unreadable storage"),
    );
    expect(
      await step(page, async () =>
        button(await openPermissions(page), "すべての許可を取り消す").click(),
      ),
    ).toEqual(expected("M13 revoke all with unreadable storage"));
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
    // 作り物の権限ログへの追記の記録（UI-S6b で足した `appends`）は、S6a の基準に無いので外して比べる。
    const { appends: _appends, ...heldLog } = await clientsLog(page);
    const whileHeld = { texts: await texts(page), log: heldLog };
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
    }).toEqual(expected("M7/M9 boot resumes saved operations, held then confirmed"));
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
    }).toEqual(expected("M7/M9 boot resume stays unsettled"));
    expect(
      await step(page, () => foreground(page), { until: "resumeApprovals", cards: true }),
    ).toEqual(expected("M7/M9 foreground resumes the same operations, still unsettled"));
    await hook(page, "settle");
    await hook(page, "logoutResume", "completed");
    expect(await step(page, () => sync(page), { until: "resumeApprovals", cards: true })).toEqual(
      expected("M7/M9 sync resumes the same operations and confirms them"),
    );
  });
});

test.describe("5.2.1 の 1 と 4.6 の M6・M9 の足し（UI-S6b）", () => {
  const PENDING = "前の操作の結果をまだ確かめられていません。";

  test("M9 と 5.2.1 の 1: 初回の切断の追記が結果不明で H も進まず印がある。写しがあれば「切断を再試行する」は同じ ID で続く", async ({
    page,
  }) => {
    await start(page, true);
    await hook(page, "next", "logoutClient", "append-unknown");
    const first = await step(page, () => confirmLogout(page, CONNECTED), { ids: true });
    // 初回: 新しい ID（logout-1）。追記の応答が無い（H = 10 のまま）。結果不明の印が一つ残る。
    expect(first.logoutIds).toEqual(["logout-1"]);
    expect((await clientsLog(page)).appends).toEqual(["logout-1 @10 unavailable"]);
    expect(await markCount(page)).toBe(1);
    await expect(clientSheet(page).getByText(PENDING)).toBeVisible();
    // 「切断を再試行する」: 保存した切断の写しがあるので (A)。門と印で止めず、同じ ID で続ける（5.2.1 の 1）。
    const retry = await step(
      page,
      async () => button(await openClient(page, CONNECTED), "切断を再試行する").click(),
      { ids: true, cards: true, until: "logoutClient" },
    );
    expect(retry.logoutIds).toEqual(["logout-1"]);
    expect(retry.calls["logoutClient"]).toBe(1);
    expect((await clientsLog(page)).appends).toEqual([
      "logout-1 @10 unavailable",
      "logout-1 @10 appended",
    ]);
    expect(retry.cards).toContain("C a1a1a1a1…a1a1a1 ログアウト済み（終了）");
    expect(retry.texts).toContain("ログアウトしました。");
  });

  test("M9 と 5.2.1 の 1: 押した時点で写しが消えていたら、新しい ID の分岐は門に入る（印がある間は送らない）", async ({
    page,
  }) => {
    await start(page, true);
    await hook(page, "next", "logoutClient", "append-unknown");
    await step(page, () => confirmLogout(page, CONNECTED), { ids: true });
    expect(await markCount(page)).toBe(1);
    await hook(page, "dropSavedLogout", CONNECTED);
    // 写しが無い: ロックの中で新しい ID を作る分岐へ。門（結果不明の印）が止める。ID も写しも作らない。
    const before = await clientsLog(page);
    await button(await openClient(page, CONNECTED), "切断を再試行する").click();
    await expect(clientSheet(page).getByText(PENDING)).toBeVisible();
    await idle(page);
    const after = await clientsLog(page);
    expect(after.logoutIds).toEqual(before.logoutIds);
    expect(after.calls).toEqual(before.calls);
    expect(after.appends).toEqual(before.appends);
    // 「確かめる」: 検証済みの head が H のまま → 外さず、「前の操作を続ける」を出す。
    await button(clientSheet(page), "確かめる").click();
    await expect(button(clientSheet(page), "前の操作を続ける")).toBeVisible();
    expect(await markCount(page)).toBe(1);
    // H + 1 に別の記録 → この試みは着かなかった。印を外すが、切断は保存した写しで同じ ID が印の外で続き得るので、
    // 「記録なし」とは言わず「確かめられません」の文を一回（直し 1、t319 の F1）。
    await hook(page, "logState", "other");
    await button(clientSheet(page), "確かめる").click();
    await expect(
      clientSheet(page).getByText(
        "前の操作が記録されたかは確かめられません。今の許可は一覧で確かめてください。",
      ),
    ).toBeVisible();
    await expect(clientSheet(page).getByText(/権限の記録に書かれていません/u)).toHaveCount(0);
    expect(await markCount(page)).toBe(0);
    // 「確かめる」は一つ目の鍵で印と世代を読み、ログと一覧を読んでから、二つ目の鍵で同じ印と世代のままと確かめて
    // 印を片付け、世代を発行する。その照合の中で読んだ一覧は、この世代に結び付く（docs/send-once.md §1.2 の 2・3、§3。
    // L131 F6 の意図した差: 以前は、ここでもう一度「一覧を更新する」を求めた）。一覧を更新せずに、新しい ID で一回だけ
    // 切断できる。
    await closeClientSheet(page);
    const done = await step(page, () => confirmLogout(page, CONNECTED), { ids: true });
    expect(done.logoutIds).toEqual(["logout-2"]);
    expect(done.texts).toContain("ログアウトしました。");
    expect(done.texts.join("")).not.toMatch(/表示している一覧が古いため/u);
  });

  test("M6（S6 で減る）: 追記の応答が無い後は、一覧を更新しても、試みの状態が決まるまで同じ対象に送らない", async ({
    page,
  }) => {
    await start(page, true);
    await hook(page, "next", "restrictClient", "append-unknown");
    const first = await step(page, async () => block(page, await openPermissions(page)), {
      cards: true,
    });
    expect(first.calls["restrictClient"]).toBe(1);
    expect(await markCount(page)).toBe(1);
    await closeClientSheet(page);
    await step(page, () => button(page, "一覧を更新する").click());
    const again = await step(page, async () => block(page, await openPermissions(page)), {
      quiet: true,
    });
    // S6a の M6 は二回目も送った（restrictClient 2）。S6b は印があるので送らない。
    expect(again.calls).toEqual({});
    expect(again.texts).toContain(PENDING);
    // 応答の無かった追記が着いていた → 「確かめる」で「記録済み」（ブロックの印でも、表の文だけ。4.4 の 30）。
    await hook(page, "logState", "landed");
    await button(clientSheet(page), "確かめる").click();
    await expect(
      clientSheet(page).getByText(
        "前の操作は、権限の記録に書かれました。今の状態は一覧で確かめてください。",
      ),
    ).toBeVisible();
    await expect(clientSheet(page).getByText("ブロックしました。")).toHaveCount(0);
    expect(await markCount(page)).toBe(0);
  });
});

test("UI-S6b の意図した差は、どれも S6a の基準より送信・呼び出しを増やさない（4.6・5.2.1 の 2）", () => {
  for (const [key, { reason, value }] of Object.entries(PAGE_S6B)) {
    const base = PAGE_BASELINE[key];
    expect(base, key).toBeDefined();
    expect(reason.length, key).toBeGreaterThan(0);
    for (const [name, count] of Object.entries(value.calls))
      expect(count, `${key} ${name}`).toBeLessThanOrEqual(base?.calls[name] ?? 0);
    expect(value.sent.length, key).toBeLessThanOrEqual(base?.sent.length ?? 0);
    expect((value.logoutIds ?? []).length, key).toBeLessThanOrEqual((base?.logoutIds ?? []).length);
  }
});
