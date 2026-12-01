/* oxlint-disable eslint/max-lines, eslint/max-lines-per-function -- Playwright の試験: 利用者の一つの流れを一つの試験に順に書き、ブラウザ・SW の中の値を読む */
// 履歴（3.2 の表の行ごと、3.3、6.2 の 3、6.3 の履歴と確定の後の戻る）。
import { expect, test, type Page } from "@playwright/test";
import {
  button,
  confirmWindow,
  expectRunning,
  historyLength,
  openGuarded,
  openHarness,
  openSheet,
  sheet,
  TARGET,
} from "./support.ts";

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

/** 前の文書（`/ui-harness/other`）から、新しい文書で試しのページを開く。 */
async function fromOther(page: Page, path = "/ui-harness"): Promise<void> {
  await page.goto("/ui-harness/other");
  await expect(page.getByRole("heading", { name: "別のルート" })).toBeVisible();
  await page.goto(path);
}

async function markDocument(page: Page): Promise<void> {
  await page.evaluate(() => {
    Reflect.set(globalThis, "documentMark", true);
  });
}

function sameDocument(page: Page): Promise<boolean> {
  return page.evaluate(() => Reflect.get(globalThis, "documentMark") === true);
}

test.describe("通常の push", () => {
  test("開くと sheet= が付いて履歴が一つ増え、戻るで閉じ、進むで開き直す", async ({ page }) => {
    await fromOther(page);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    const before = await historyLength(page);
    await openSheet(page, "ふだんのシート", "plain");
    expect(await historyLength(page)).toBe(before + 1);
    await markDocument(page);
    await page.goBack();
    await expect(sheet(page)).toHaveCount(0);
    await expect(page).toHaveURL(/\/ui-harness$/u);
    await page.goForward();
    await expect(page.getByRole("dialog", { name: "ふだんのシート" })).toBeVisible();
    await expect(page).toHaveURL(/sheet=plain/u);
    // 進むで開き直したシートも、この文書で積んだ項目（印あり）なので、「×」は戻る一回で閉じる。
    await page.getByRole("button", { name: "閉じる", exact: true }).click();
    await expect(sheet(page)).toHaveCount(0);
    await expect(page).toHaveURL(/\/ui-harness$/u);
    expect(await historyLength(page)).toBe(before + 1);
    expect(await sameDocument(page)).toBe(true);
    // 履歴が余らない: もう一度の戻るは前のページ。
    await page.goBack();
    await expect(page.getByRole("heading", { name: "別のルート" })).toBeVisible();
  });

  test("ガード中の戻る: 部品は外れず、URL が sheet= 付きに戻り、確かめの窓。焦点と処理は保つ", async ({
    page,
  }) => {
    await fromOther(page);
    await openGuarded(page);
    const length = await historyLength(page);
    await button(page, "段階を進める").focus();
    await button(page, "中止する").focus();
    await page.goBack();
    await expect(confirmWindow(page)).toHaveAccessibleName("試しの操作を中止しますか？");
    await expect(page).toHaveURL(/sheet=guard/u);
    await expect(button(page, "操作を続ける")).toBeFocused();
    await expect(page.getByTestId("mounts")).toHaveText("1/0");
    await expect(page.getByTestId("lifetime")).toHaveText("0");
    await expectRunning(page);
    expect(await historyLength(page)).toBe(length);
    await button(page, "操作を続ける").click();
    await expect(button(page, "中止する")).toBeFocused();
    await expect(sheet(page)).toBeVisible();
    // 閉じると決めたあと、履歴は余らない。
    await page.goBack();
    await button(page, "中止して閉じる").click();
    await expect(sheet(page)).toHaveCount(0);
    await expect(page).toHaveURL(/\/ui-harness$/u);
    expect(await historyLength(page)).toBe(length);
    await expect(page.getByTestId("op")).toContainText("stopped");
    await page.goBack();
    await expect(page.getByRole("heading", { name: "別のルート" })).toBeVisible();
  });

  test("確かめの窓を出している間の戻るでも、閉じずに sheet= 付きに戻る", async ({ page }) => {
    await openHarness(page);
    await openGuarded(page);
    await button(page, "中止").click();
    await expect(confirmWindow(page)).toBeVisible();
    await page.goBack();
    await page.waitForTimeout(200);
    await expect(page).toHaveURL(/sheet=guard/u);
    await expect(confirmWindow(page)).toBeVisible();
    await expect(page.getByTestId("mounts")).toHaveText("1/0");
    await expectRunning(page);
  });
});

test.describe("シートからシートへ", () => {
  test("置き換えで移り、戻る一回で元のページ", async ({ page }) => {
    await fromOther(page);
    await openSheet(page, "ふだんのシート", "plain");
    const length = await historyLength(page);
    await button(page, "長い本文のシートへ").click();
    await expect(page.getByRole("dialog", { name: "長い本文のシート" })).toBeVisible();
    await expect(page).toHaveURL(/sheet=long/u);
    expect(await historyLength(page)).toBe(length);
    await page.goBack();
    await expect(sheet(page)).toHaveCount(0);
    await expect(page).toHaveURL(/\/ui-harness$/u);
  });

  test("元の項目の印を引き継ぐ: 「×」は戻る一回で閉じる", async ({ page }) => {
    await fromOther(page);
    await openSheet(page, "ふだんのシート", "plain");
    await button(page, "長い本文のシートへ").click();
    await page.getByRole("button", { name: "閉じる", exact: true }).first().click();
    await expect(sheet(page)).toHaveCount(0);
    await page.goBack();
    await expect(page.getByRole("heading", { name: "別のルート" })).toBeVisible();
  });

  test("元が直接リンクなら「×」は置き換えのまま。戻るは文書を離れる", async ({ page }) => {
    await fromOther(page, "/ui-harness?sheet=plain");
    await expect(page.getByRole("dialog", { name: "ふだんのシート" })).toBeVisible();
    const length = await historyLength(page);
    await button(page, "長い本文のシートへ").click();
    await expect(page).toHaveURL(/sheet=long/u);
    await page.getByRole("button", { name: "閉じる", exact: true }).first().click();
    await expect(sheet(page)).toHaveCount(0);
    await expect(page).toHaveURL(/\/ui-harness$/u);
    expect(await historyLength(page)).toBe(length);
    await page.goBack();
    await expect(page.getByRole("heading", { name: "別のルート" })).toBeVisible();
  });
});

test.describe("直接リンク・古い URL", () => {
  for (const { name, path, kind } of [
    { name: "直接リンク", path: "/ui-harness?sheet=plain", kind: "plain" },
    { name: "古い URL", path: "/ui-harness/legacy", kind: "input" },
  ]) {
    test(`${name}: 「×」で置き換えて閉じ、項目は増えない。戻るは文書を離れる`, async ({ page }) => {
      await fromOther(page, path);
      await expect(page).toHaveURL(new RegExp(`/ui-harness\\?sheet=${kind}$`, "u"));
      await expect(sheet(page)).toBeVisible();
      await expect(page.locator("dialog.sheet h2")).toBeFocused();
      const length = await historyLength(page);
      await page.getByRole("button", { name: "閉じる", exact: true }).click();
      await expect(sheet(page)).toHaveCount(0);
      await expect(page).toHaveURL(/\/ui-harness$/u);
      expect(await historyLength(page)).toBe(length);
      await page.goBack();
      await expect(page.getByRole("heading", { name: "別のルート" })).toBeVisible();
    });
  }

  test("直接リンクのガード中の戻るは守らない（文書を離れる。出荷の構成では確かめも出ない）", async ({
    page,
  }) => {
    await fromOther(page, "/ui-harness?sheet=guard");
    await button(page, "始める").click();
    let dialogs = 0;
    page.on("dialog", (dialog) => {
      dialogs += 1;
      void dialog.dismiss();
    });
    await page.goBack();
    await expect(page.getByRole("heading", { name: "別のルート" })).toBeVisible();
    expect(dialogs).toBe(0);
  });
});

test.describe("再読み込み（3.3）", () => {
  test("再読み込みで開き直し、最初の段階から始まる。「×」は置き換え。前の文書の項目への戻るを記録する", async ({
    page,
  }) => {
    await fromOther(page);
    await openGuarded(page);
    await button(page, "終える").click();
    const length = await historyLength(page);
    await page.reload();
    await expect(page.getByRole("dialog", { name: "ガードのシート" })).toBeVisible();
    await expect(page.getByTestId("op")).toHaveText("なし");
    await expect(page.getByRole("button", { name: "閉じる", exact: true })).toBeVisible();
    await markDocument(page);
    await page.getByRole("button", { name: "閉じる", exact: true }).click();
    await expect(sheet(page)).toHaveCount(0);
    await expect(page).toHaveURL(/\/ui-harness$/u);
    expect(await historyLength(page)).toBe(length);
    // P の項目が二つ並ぶ（前の文書の P と、置き換えた P）。前の文書の項目への戻る:
    await page.goBack();
    await expect(page).toHaveURL(/\/ui-harness$/u);
    await expect(page.getByRole("heading", { level: 1, name: "シートの試し" })).toBeVisible();
    test.info().annotations.push({
      type: "chromium-back-after-reload",
      description: (await sameDocument(page)) ? "same-document navigate" : "document load",
    });
    await page.goBack();
    await expect(page.getByRole("heading", { name: "別のルート" })).toBeVisible();
  });

  test("再読み込みの直後のガード中の戻る・進む: 文書の移動なら守らず、同じ文書なら確かめの窓", async ({
    page,
  }) => {
    await fromOther(page);
    await openSheet(page, "ガードのシート", "guard");
    await page.reload();
    await expect(page.getByRole("dialog", { name: "ガードのシート" })).toBeVisible();
    await button(page, "始める").click();
    await markDocument(page);
    let dialogs = 0;
    page.on("dialog", (dialog) => {
      dialogs += 1;
      void dialog.dismiss();
    });
    await page.goBack();
    await page.waitForTimeout(300);
    const same = await sameDocument(page);
    test.info().annotations.push({
      type: "chromium-guarded-back-after-reload",
      description: same ? "same-document (beforeNavigate)" : "document load (not guarded, L100)",
    });
    if (same) {
      await expect(confirmWindow(page)).toBeVisible();
      await expect(page).toHaveURL(/sheet=guard/u);
    } else {
      await expect(page).toHaveURL(/\/ui-harness$/u);
      await expect(sheet(page)).toHaveCount(0);
      expect(dialogs).toBe(0);
      // 再読み込みの後の「進む」: 印なしで開き直し、「×」は置き換え。
      await page.goForward();
      await expect(page.getByRole("dialog", { name: "ガードのシート" })).toBeVisible();
      await expect(page.getByTestId("op")).toHaveText("なし");
      const length = await historyLength(page);
      await page.getByRole("button", { name: "閉じる", exact: true }).click();
      await expect(page).toHaveURL(/\/ui-harness$/u);
      expect(await historyLength(page)).toBe(length);
    }
  });

  test("G1: 再読み込みの後、戻る → 進むで開き直し（最初の段階）、「×」は置き換えで項目が増えない", async ({
    page,
  }) => {
    await fromOther(page);
    await openSheet(page, "ふだんのシート", "plain");
    await page.reload();
    await expect(page.getByRole("dialog", { name: "ふだんのシート" })).toBeVisible();
    await page.goBack();
    await expect(page).toHaveURL(/\/ui-harness$/u);
    await expect(sheet(page)).toHaveCount(0);
    await expect(page.getByTestId("hold")).toHaveText("止めていません");
    await page.goForward();
    await expect(page.getByRole("dialog", { name: "ふだんのシート" })).toBeVisible();
    await expect(page).toHaveURL(/sheet=plain$/u);
    const length = await historyLength(page);
    await page.getByRole("button", { name: "閉じる", exact: true }).click();
    await expect(sheet(page)).toHaveCount(0);
    await expect(page).toHaveURL(/\/ui-harness$/u);
    expect(await historyLength(page)).toBe(length);
    await expect(page.getByTestId("hold")).toHaveText("止めていません");
  });

  test("G1: 再読み込みの後のガード中の戻る → 確かめて閉じる → 進むで開き直し、「×」は置き換え", async ({
    page,
  }) => {
    await fromOther(page);
    await openSheet(page, "ガードのシート", "guard");
    await page.reload();
    await expect(page.getByRole("dialog", { name: "ガードのシート" })).toBeVisible();
    await button(page, "始める").click();
    await markDocument(page);
    await page.goBack();
    await page.waitForTimeout(300);
    const same = await sameDocument(page);
    test.info().annotations.push({
      type: "chromium-guarded-back-after-reload (G1)",
      description: same ? "same-document (beforeNavigate)" : "document load (not guarded, L100)",
    });
    if (same) {
      await expect(confirmWindow(page)).toBeVisible();
      await button(page, "中止して閉じる").click();
    }
    await expect(page).toHaveURL(/\/ui-harness$/u);
    await expect(sheet(page)).toHaveCount(0);
    await page.goForward();
    await expect(page.getByRole("dialog", { name: "ガードのシート" })).toBeVisible();
    await expect(page).toHaveURL(/sheet=guard$/u);
    // 開き直したシートは最初の段階から（ガードは無い）。
    await expect(page.getByRole("button", { name: "閉じる", exact: true })).toBeVisible();
    const length = await historyLength(page);
    await page.getByRole("button", { name: "閉じる", exact: true }).click();
    await expect(sheet(page)).toHaveCount(0);
    await expect(page).toHaveURL(/\/ui-harness$/u);
    expect(await historyLength(page)).toBe(length);
  });

  test("起動・一覧の読み込みの間は sheet= を消さず、見つかれば開く", async ({ page }) => {
    await page.goto(`/ui-harness?keep=1&sheet=target&t=${TARGET}#anchor`);
    await expect(page.getByRole("heading", { level: 1, name: "シートの試し" })).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`sheet=target&t=${TARGET}`, "u"));
    await expect(page.getByRole("dialog", { name: "対象のあるシート" })).toBeVisible();
    await page.getByRole("button", { name: "閉じる", exact: true }).click();
    await expect(page).toHaveURL(/\/ui-harness\?keep=1#anchor$/u);
  });

  for (const { name, query } of [
    { name: "見つからない対象", query: "sheet=target&t=ffffffffffffffff" },
    { name: "形の違う対象", query: "sheet=target&t=secret-value" },
    { name: "表に無い種類", query: "sheet=connect" },
  ]) {
    test(`${name}は、開けないと決まってから URL から外し、一行で知らせる`, async ({ page }) => {
      await page.goto(`/ui-harness?keep=1&${query}#anchor`);
      await expect(page.getByRole("status")).toHaveText("この画面は開けませんでした。");
      await expect(page).toHaveURL(/\/ui-harness\?keep=1#anchor$/u);
      await expect(sheet(page)).toHaveCount(0);
      await expect(page.getByTestId("hold")).toHaveText("止めていません");
    });
  }

  test("見つからない対象も、一覧を読み終えるまでは sheet= を消さない", async ({ page }) => {
    // 読み込み中の二つの条件を確かめてから、試験用の時計で一覧の完了へ進める。
    const start = new Date("2026-01-01T00:00:00Z");
    await page.clock.install({ time: start });
    await page.clock.pauseAt(start.getTime() + 60_000);
    await page.goto("/ui-harness?sheet=target&t=ffffffffffffffff");
    await expect(page.getByRole("heading", { level: 1, name: "シートの試し" })).toBeVisible();
    await expect(page).toHaveURL(/sheet=target/u);
    await expect(page.getByTestId("hold")).toHaveText("止めています");
    await page.clock.runFor(600);
    await expect(page).not.toHaveURL(/sheet=/u);
  });

  test("シートの中の入力は URL に入らない", async ({ page }) => {
    await openHarness(page);
    await openSheet(page, "入力のあるシート", "input");
    await page.getByLabel("名前").fill("nostrconnect://secret");
    await page.getByLabel("メモ").fill("bunker://secret");
    await page.getByTestId("input-submit").click();
    expect(page.url()).not.toContain("secret");
    expect(await page.evaluate(() => JSON.stringify(history.state))).not.toContain("secret");
  });
});

test.describe("連続の操作と確定の後の戻る", () => {
  test("開く→戻る→進む→戻るを速く続けても、閉じた状態に落ち着く", async ({ page }) => {
    await fromOther(page);
    const length = await historyLength(page);
    await button(page, "ふだんのシート").click();
    await page.goBack();
    await page.goForward();
    await page.goBack();
    await expect(page).toHaveURL(/\/ui-harness$/u);
    await expect(sheet(page)).toHaveCount(0);
    await expect(page.getByTestId("busy")).toHaveText("idle");
    await expect(page.getByTestId("hold")).toHaveText("止めていません");
    expect(await historyLength(page)).toBe(length + 1);
    await page.goBack();
    await expect(page.getByRole("heading", { name: "別のルート" })).toBeVisible();
  });

  test("確定の後の戻るの印は一回で消える（次の戻るはふつうに扱う）", async ({ page }) => {
    await fromOther(page);
    await openSheet(page, "ふだんのシート", "plain");
    await page.getByRole("button", { name: "閉じる", exact: true }).click();
    await expect(sheet(page)).toHaveCount(0);
    await openSheet(page, "ふだんのシート", "plain");
    await page.goBack();
    await expect(sheet(page)).toHaveCount(0);
    await expect(page).toHaveURL(/\/ui-harness$/u);
    await page.goBack();
    await expect(page.getByRole("heading", { name: "別のルート" })).toBeVisible();
  });

  test("連打で二つ戻ったとき: 印は使わず、実際に別のルートへ移ったのでページの寿命を終える", async ({
    page,
  }) => {
    await openHarness(page);
    await page.getByRole("link", { name: "別のルートへ" }).click();
    await expect(page.getByTestId("other-lifetime")).toHaveText("ページの寿命の中止: 1");
    await page.getByRole("link", { name: "試しのページへ" }).click();
    await expect(page.getByRole("heading", { level: 1, name: "シートの試し" })).toBeVisible();
    await openSheet(page, "ふだんのシート", "plain");
    await page.evaluate(() => {
      document.querySelector<HTMLButtonElement>("dialog.sheet .sheet-close")?.click();
      history.back();
    });
    await expect(page.getByRole("heading", { name: "別のルート" })).toBeVisible();
    // 一つ目は最初に別のルートへ移ったとき、二つ目がこの連打の戻る。
    await expect(page.getByTestId("other-lifetime")).toHaveText("ページの寿命の中止: 2");
  });

  test("popstate が来ないまま 1 秒過ぎたら置き換えで閉じ、遅れた popstate はふつうの戻る", async ({
    page,
  }) => {
    await fromOther(page);
    await openSheet(page, "ふだんのシート", "plain");
    await page.evaluate(() => {
      const back = history.back.bind(history);
      history.back = () => {
        setTimeout(back, 1600);
      };
    });
    await page.getByRole("button", { name: "閉じる", exact: true }).click();
    await expect(sheet(page)).toHaveCount(0, { timeout: 1500 });
    await expect(page).toHaveURL(/\/ui-harness$/u);
    // 遅れて来た戻るは、置き換えた P から前の P へのふつうの戻る（シートは開かず、ページの寿命も続く）。
    await page.waitForTimeout(800);
    await expect(page).toHaveURL(/\/ui-harness$/u);
    await expect(sheet(page)).toHaveCount(0);
    await expect(page.getByTestId("lifetime")).toHaveText("0");
    await expect(page.getByTestId("busy")).toHaveText("idle");
  });
});

test.describe("差し戻し 1（t252）", () => {
  test("F1: 読み込み中の対象を戻るで取り消すと、自動遷移の止めが外れて見直す", async ({ page }) => {
    await openHarness(page);
    await expect(page.getByTestId("hold")).toHaveText("止めていません");
    await button(page, "一覧を読み直す（3 秒）").click();
    await page.getByRole("link", { name: "対象のあるシート（URL のリンク）" }).click();
    await expect(page).toHaveURL(new RegExp(`sheet=target&t=${TARGET}$`, "u"));
    await expect(page.getByTestId("hold")).toHaveText("止めています");
    await expect(sheet(page)).toHaveCount(0);
    const rechecks = Number(await page.getByTestId("rechecks").textContent());
    await page.goBack();
    await expect(page).toHaveURL(/\/ui-harness$/u);
    await expect(page.getByTestId("hold")).toHaveText("止めていません");
    await expect(page.getByTestId("rechecks")).toHaveText(String(rechecks + 1));
    // 一覧を読み終えても、取り消した対象は開かない。
    await page.waitForTimeout(3300);
    await expect(sheet(page)).toHaveCount(0);
    await expect(page.getByTestId("hold")).toHaveText("止めていません");
  });

  test("F2: 確かめの窓を出したまま戻っても、窓を閉じるとシートの元の焦点へ戻る", async ({
    page,
  }) => {
    await openHarness(page);
    await openGuarded(page);
    await button(page, "中止する").click();
    await expect(button(page, "操作を続ける")).toBeFocused();
    await page.goBack();
    await expect(page).toHaveURL(/sheet=guard/u);
    await expect(page.getByTestId("busy")).toHaveText("idle");
    await expect(confirmWindow(page)).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(confirmWindow(page)).toHaveCount(0);
    await expect(button(page, "中止する")).toBeFocused();
    // 「続ける」で閉じても同じ。
    await button(page, "中止する").click();
    await page.goBack();
    await expect(page.getByTestId("busy")).toHaveText("idle");
    await button(page, "操作を続ける").click();
    await expect(button(page, "中止する")).toBeFocused();
  });

  for (const name of [
    "引数の違うシート（試し）",
    "表に無いシート（試し）",
    "形の違う対象（試し）",
  ]) {
    test(`F4: ${name}は開かず、URL にも履歴にも書かない`, async ({ page }) => {
      await openHarness(page);
      const length = await historyLength(page);
      await button(page, name).click();
      await page.waitForTimeout(300);
      await expect(sheet(page)).toHaveCount(0);
      await expect(page).toHaveURL(/\/ui-harness$/u);
      expect(await historyLength(page)).toBe(length);
      expect(page.url()).not.toMatch(/demo-input|secret|sheet=/u);
      await expect(page.getByTestId("hold")).toHaveText("止めていません");
    });
  }
});
