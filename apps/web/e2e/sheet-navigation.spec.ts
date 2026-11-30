/* oxlint-disable eslint/max-lines-per-function -- Playwright の試験: 利用者の一つの流れを一つの試験に順に書き、ブラウザ・SW の中の値を読む */
// 浅くない遷移・ページの寿命・自動遷移の止め方・R1c の着地（3.2・3.4、6.2 の 7・8、6.3）。
import { expect, test, type Page } from "@playwright/test";
import {
  button,
  confirmWindow,
  expectRunning,
  openGuarded,
  openHarness,
  openSheet,
  sheet,
} from "./support.ts";

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

const account = "a".repeat(64);
const job = "c".repeat(64);
const deadline = 4102444800000;
const confirmQuery = `account=${account}&job=${job}&deadline=${deadline}`;

async function expectAlive(page: Page): Promise<void> {
  await expect(page.getByTestId("lifetime")).toHaveText("0");
  await expect(page.getByTestId("mounts")).toHaveText("1/0");
  await expectRunning(page);
}

test.describe("拒否した浅くない遷移", () => {
  test("シートの中の別のルートへのリンク: 取り消して確かめの窓。ページの寿命は終えず、処理は続き、次の試行の signal も有効", async ({
    page,
  }) => {
    await openHarness(page);
    await openGuarded(page);
    await page.getByRole("link", { name: "シートの中のリンク（別のルート）" }).click();
    await expect(confirmWindow(page)).toHaveAccessibleName("試しの操作を中止しますか？");
    await expect(page).toHaveURL(/\/ui-harness\?sheet=guard$/u);
    await expectAlive(page);
    await button(page, "操作を続ける").click();
    await expect(confirmWindow(page)).toHaveCount(0);
    await expectAlive(page);
    // 同じページの次の試行に、中止済みの signal が渡らない。
    await button(page, "始める").click();
    await expect(page.getByTestId("op")).toContainText("2 running");
    await expect(page.getByTestId("op")).toContainText("有効な signal");
    await expectAlive(page);
    // 閉じると決めたら、同じ遷移をもう一度始める。実際に離れたのでページの寿命を終える。
    await page.getByRole("link", { name: "シートの中のリンク（別のルート）" }).click();
    await button(page, "中止して閉じる").click();
    await expect(page.getByRole("heading", { name: "別のルート" })).toBeVisible();
    await expect(page.getByTestId("other-lifetime")).toHaveText("ページの寿命の中止: 1");
  });

  test("別のルートへの popstate: 取り消して確かめの窓。ページの寿命は終えない", async ({
    page,
  }) => {
    await page.goto("/ui-harness/other");
    await page.getByRole("link", { name: "試しのページへ" }).click();
    await expect(page.getByRole("heading", { level: 1, name: "シートの試し" })).toBeVisible();
    await expect(page.getByTestId("lifetime")).toHaveText("0");
    await openGuarded(page);
    await page.evaluate(() => {
      history.go(-2);
    });
    await expect(confirmWindow(page)).toBeVisible();
    await expect(page).toHaveURL(/\/ui-harness\?sheet=guard$/u);
    await expectAlive(page);
    await button(page, "操作を続ける").click();
    await expectAlive(page);
  });

  test("シートの上の承認待ちのリンクも、ガード中は確かめの窓を通る", async ({ page }) => {
    await openHarness(page);
    await button(page, "承認待ちを置く（試し）").click();
    await openGuarded(page);
    const link = page.getByRole("link", { name: "承認待ちが 1 件あります" });
    await expect(link).toHaveAttribute("href", `/confirm?${confirmQuery}`);
    await link.click();
    await expect(confirmWindow(page)).toBeVisible();
    await expect(page).toHaveURL(/sheet=guard/u);
    await expectAlive(page);
  });

  test("ガードが無ければ、承認待ちのリンクでそのまま確認ページへ移る（自動遷移の止めはリンクを止めない）", async ({
    page,
  }) => {
    await openHarness(page);
    await button(page, "承認待ちを置く（試し）").click();
    await openSheet(page, "ふだんのシート", "plain");
    await page.getByRole("link", { name: "承認待ちが 1 件あります" }).click();
    await expect(page).toHaveURL(new RegExp(`/confirm\\?${confirmQuery}$`, "u"));
    await expect(page.locator("dialog.sheet")).toHaveCount(0);
  });
});

test.describe("自動遷移の止め方（3.4）", () => {
  test("開き始めから閉じる確定まで止め、閉じる確定で見直しを一度頼む", async ({ page }) => {
    await openHarness(page);
    await expect(page.getByTestId("hold")).toHaveText("止めていません");
    await button(page, "ふだんのシート").click();
    await expect(page.getByTestId("hold")).toHaveText("止めています");
    await expect(page.getByTestId("rechecks")).toHaveText("0");
    await page.keyboard.press("Escape");
    await expect(sheet(page)).toHaveCount(0);
    await expect(page.getByTestId("hold")).toHaveText("止めていません");
    await expect(page.getByTestId("rechecks")).toHaveText("1");
  });

  test("拒否した戻るの積み直しと、確かめの窓の間は止めたまま。閉じると決めて初めて見直す", async ({
    page,
  }) => {
    await openHarness(page);
    await openGuarded(page);
    await page.goBack();
    await expect(confirmWindow(page)).toBeVisible();
    await expect(page.getByTestId("hold")).toHaveText("止めています");
    await expect(page.getByTestId("rechecks")).toHaveText("0");
    await button(page, "操作を続ける").click();
    await expect(page.getByTestId("hold")).toHaveText("止めています");
    await button(page, "中止").click();
    await button(page, "中止して閉じる").click();
    await expect(sheet(page)).toHaveCount(0);
    await expect(page.getByTestId("hold")).toHaveText("止めていません");
    await expect(page.getByTestId("rechecks")).toHaveText("1");
  });

  test("止めている間は、シートの上に件数と確認ページへのリンクを出す", async ({ page }) => {
    await openHarness(page);
    await button(page, "承認待ちを置く（試し）").click();
    await openSheet(page, "長い本文のシート", "long");
    await expect(page.getByRole("link", { name: "承認待ちが 1 件あります" })).toBeVisible();
  });
});

test.describe("R1c の着地とハッシュ", () => {
  test("ガード中のシートを開いた窓に、通知の URL（/#approve&…）で着地すると、確認ページへ移る", async ({
    page,
  }) => {
    await openHarness(page);
    await openGuarded(page);
    let dialogs = 0;
    page.on("dialog", (dialog) => {
      dialogs += 1;
      void dialog.dismiss();
    });
    await page.evaluate((query) => {
      location.href = `/#approve&${query}`;
    }, confirmQuery);
    await expect(page).toHaveURL(new RegExp(`/confirm\\?${confirmQuery}$`, "u"));
    expect(dialogs).toBe(0);
  });

  test("/?sheet=connect#approve&… は移らず、ハッシュだけ消え、戻る・進むで戻ってこない", async ({
    page,
  }) => {
    await page.goto("/ui-harness/other");
    await page.goto(`/?sheet=connect#approve&${confirmQuery}`);
    // 確認ページへは移らず、ハッシュは消える。ホームの接続のシート（S3 から）は、アカウントが `ready` でない
    // （この試験は作り物の起動を使わず、未登録）ので、3.3 のとおり置き換えで外れる。`ready` のときは
    // sheet-connect-entry.spec.ts で見る。
    await expect(page).toHaveURL(/\/$/u);
    await expect(page.getByText("この画面は開けませんでした。")).toBeVisible();
    await page.waitForTimeout(300);
    await expect(page).toHaveURL(/\/$/u);
    await page.goBack();
    await expect(page.getByRole("heading", { name: "別のルート" })).toBeVisible();
    await page.goForward();
    await expect(page).toHaveURL(/\/$/u);
    expect(await page.evaluate(() => location.hash)).toBe("");
  });

  test("試しのページの sheet= 付きの URL でも、#approve& は消えて、開閉と戻る・進むで戻ってこない", async ({
    page,
  }) => {
    await page.goto(`/ui-harness?sheet=plain#approve&${confirmQuery}`);
    await expect(page.getByRole("dialog", { name: "ふだんのシート" })).toBeVisible();
    await expect(page).toHaveURL(/\/ui-harness\?sheet=plain$/u);
    await page.getByRole("button", { name: "閉じる", exact: true }).click();
    await expect(page).toHaveURL(/\/ui-harness$/u);
    await openSheet(page, "ふだんのシート", "plain");
    await page.goBack();
    await page.goForward();
    await expect(page).toHaveURL(/\/ui-harness\?sheet=plain$/u);
    expect(await page.evaluate(() => location.hash)).toBe("");
  });

  test("ふつうのアンカーは、シートの開閉で消えない", async ({ page }) => {
    await openHarness(page, "/ui-harness#part");
    await openSheet(page, "ふだんのシート", "plain");
    await expect(page).toHaveURL(/\/ui-harness\?sheet=plain#part$/u);
    await page.keyboard.press("Escape");
    await expect(page).toHaveURL(/\/ui-harness#part$/u);
  });
});
