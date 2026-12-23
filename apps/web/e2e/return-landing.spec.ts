// t541（docs/ui-sheets.md 3.4）: 通知を押すと Rime は前面に出るが、iOS がアドレスを届けないことがある。ページは 1 秒待ち、
// 届かなければ、離れている間に知らせた依頼を自分で開く。離れると何かを失うシートには残り、上の帯だけを出す。
// 本物のサーバーを通す流れは `e2e-i6/return-landing.spec.mjs`。
import { expect, test, type Page } from "@playwright/test";
import {
  confirmPage,
  confirmPath,
  DEADLINE,
  hide,
  hookCall,
  JOB,
  put,
  rows,
  start,
} from "./approvals-support.ts";
import { CONNECTED, loaded, openClient } from "./clients-support.ts";
import { advanceTo, begin, openAdd } from "./devices-sas-support.ts";
import { dialog, iPhone, sasPoint, settled } from "./real-entry.ts";

test.use(iPhone);
const LAND_MS = 2000;
const OTHER = "f".repeat(64);
const showing = (job: string) => new RegExp(`/confirm\\?.*job=${job}`, "u");

/** ほかのアプリが前面の間に知らせ、Rime が前面に戻る。 */
async function comeBack(page: Page, ...jobs: [job: string, deadline: number][]): Promise<void> {
  await hide(page, true);
  await Promise.all(jobs.map(([job, deadline]) => put(page, job, deadline)));
  await hide(page, false);
}

const landings = async (page: Page) =>
  (await rows(page))
    .filter(({ event }) => event === "approval-landed")
    .map(({ job, source }) => ({ job, source }));

/** 確認ページの上に残る行。画面の外へ流れない。 */
const others = (page: Page) => page.getByRole("link", { name: "ほかの依頼も届いています" });

test("アプリの詳細のシートから、一番新しい依頼を一度だけ開く。ほかの依頼も見え、一度で移れる", async ({
  page,
}) => {
  await start(page, "/clients", { clients: { shared: true } });
  await loaded(page);
  await openClient(page, CONNECTED);
  await comeBack(page, [OTHER, DEADLINE - 60], [JOB, DEADLINE]);
  await expect(page).toHaveURL(showing(JOB), { timeout: LAND_MS });
  await expect.poll(() => landings(page)).toEqual([{ job: JOB, source: "return" }]);
  await others(page).click();
  await expect(page).toHaveURL(showing(OTHER));
  await expect(page.getByRole("button", { name: "拒否" })).toBeEnabled();
  // どちらも開いた。離れて戻っても、もう自分では開かない。
  await page.getByRole("link", { name: "ホームへ" }).click();
  await hide(page, true);
  await hide(page, false);
  await expect(page.getByRole("link", { name: "承認待ち 2 件" })).toBeVisible();
  await page.waitForTimeout(LAND_MS);
  await expect(page).toHaveURL(/\/$/u);
});

for (const { name, before, away } of [
  { name: "前から待つ古い依頼", before: [OTHER, DEADLINE - 60], away: [] },
  { name: "離れている間に来た新しい依頼", before: undefined, away: [[OTHER, DEADLINE + 60]] },
] satisfies {
  name: string;
  before: [string, number] | undefined;
  away: [string, number][];
}[]) {
  test(`読んでいる途中の依頼は、前面に戻っても${name}に入れ替えない。行は見えたままで、一度で移れる`, async ({
    page,
  }) => {
    await start(page, "/history");
    if (before !== undefined) await put(page, ...before);
    await put(page, JOB, DEADLINE);
    await page.goto(confirmPath);
    const refuse = page.getByRole("button", { name: "拒否" });
    await expect(refuse).toBeEnabled();
    await refuse.scrollIntoViewIfNeeded();
    await comeBack(page, ...away);
    await expect(others(page)).toBeInViewport({ ratio: 1 });
    await page.waitForTimeout(LAND_MS);
    await expect(page).toHaveURL(confirmPage);
    await expect(refuse).toBeEnabled();
    await expect(others(page)).toBeInViewport({ ratio: 1 });
    await others(page).click();
    await expect(page).toHaveURL(showing(OTHER));
  });
}

test("自分でホームへ移ると、まだ開いていない依頼へも連れ戻さず、行を残す", async ({ page }) => {
  await start(page, "/history");
  await put(page, OTHER, DEADLINE - 60);
  await put(page, JOB, DEADLINE);
  await page.getByRole("link", { name: "承認待ち 2 件" }).click();
  await expect(page).toHaveURL(showing(JOB));
  await page.getByRole("link", { name: "ホームへ" }).click();
  await expect(page).toHaveURL(/\/$/u);
  // 承認待ちの見直しは 2 秒ごと、照合は約 5 秒ごと。
  await page.waitForTimeout(7000);
  await expect(page).toHaveURL(/\/$/u);
  await expect(page.getByRole("link", { name: "承認待ち 2 件" })).toBeVisible();
});

test("前の依頼の終わりの画面からも同じ速さで開き、履歴の項目を増やさない", async ({ page }) => {
  await start(page, "/");
  await hookCall(page, "end", JOB, "ok");
  // 仕掛けで置いた結果を残すため、同じ文書のまま移る。
  await page.evaluate((path) => {
    const link = document.createElement("a");
    link.href = path;
    document.body.append(link);
    link.click();
  }, confirmPath);
  await expect(page.getByText("承認しました", { exact: true })).toBeVisible();
  const entries = await page.evaluate(() => history.length);
  await comeBack(page, [OTHER, DEADLINE]);
  await expect(page).toHaveURL(showing(OTHER), { timeout: LAND_MS });
  expect(await page.evaluate(() => history.length)).toBe(entries);
});

test("アドレスも届いたら、着地は一度だけ。押した依頼が別なら、アドレスが勝つ", async ({ page }) => {
  await start(page, "/history");
  await page.getByRole("link", { name: "ホーム", exact: true }).click();
  await expect(page).toHaveURL(/\/$/u);
  const entries = await page.evaluate(() => history.length);
  // 押した通知は古いほう（JOB）。新しいほうも待っている。
  await comeBack(page, [JOB, DEADLINE], [OTHER, DEADLINE + 60]);
  await page.waitForTimeout(300);
  await page.evaluate((path) => {
    location.hash = `approve&${path.slice(path.indexOf("?") + 1)}`;
  }, confirmPath);
  await expect(page).toHaveURL(confirmPage);
  await page.waitForTimeout(LAND_MS);
  await expect(page).toHaveURL(confirmPage);
  expect(await page.evaluate(() => history.length)).toBe(entries + 1);
  await expect.poll(() => landings(page)).toEqual([{ job: JOB, source: "native" }]);
});

test("入れかけの接続のコードがあるシートには残り、帯から一度で開ける", async ({ page }) => {
  await start(page, "/", { connect: {} });
  await page.getByRole("button", { name: "アプリをつなぐ", exact: true }).click();
  const sheet = dialog(page, "アプリをつなぐ");
  await settled(page);
  await sheet.getByLabel("nostrconnect://").fill("nostrconnect://abc");
  await comeBack(page, [JOB, DEADLINE]);
  const band = sheet.getByRole("link", { name: "承認待ちが 1 件あります" });
  await expect(band).toBeVisible();
  await page.waitForTimeout(LAND_MS);
  await expect(sheet.getByLabel("nostrconnect://")).toHaveValue("nostrconnect://abc");
  await band.click();
  await expect(page).toHaveURL(confirmPage);
});

test("端末の照合の途中のシートには残る", async ({ page }) => {
  await start(page, "/devices", { kits: 1, devices: true, sas: "staged" });
  const sheet = await openAdd(page);
  await begin(page);
  await advanceTo(page, "comparing");
  await comeBack(page, [JOB, DEADLINE]);
  await expect(sheet.getByRole("link", { name: "承認待ちが 1 件あります" })).toBeVisible();
  await page.waitForTimeout(LAND_MS);
  await expect(sheet).toBeVisible();
  expect(await sasPoint(page)).toBe("comparing");
});
