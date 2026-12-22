/* oxlint-disable eslint/no-await-in-loop -- 一覧の上の文を一つずつ、無いことを確かめる */
// 既定の版 2 のビルドで、文書を離れて戻った後の SAS のシートの状態（docs/ui-s5-plan.md 2.7・13 章の 2: 再読み込みと同じ）。
// 版 2 のページは BFCache に入ったり入らなかったりする（`pageshow.persisted` が決まらない）ので、この試験は復元の有無を
// 断言せず、どちらの経路でも成り立つ不変条件だけを確かめる:
// - シートは開いたまま（復元でも、通常の読み込みでも）。
// - 照合の途中の状態（絵文字の照合の欄・打った照合コード・成功や中止の文）は残らない。最初の段階から。
// - 前の試行を止めている間の待ちは終わり、新しい照合コードで始められる。
// 復元の経路そのものは、版 1 のビルドの devices-sas-bfcache-build.spec.ts が決まって通す。
import { expect, test, type Page } from "@playwright/test";
import { iPhone } from "./real-entry.ts";
import { addSheet, advanceTo, begin, openAdd, start, TEXT } from "./devices-sas-support.ts";

test.use(iPhone);

const RESTORED = "rimeRestored";

async function leaveAndReturn(page: Page): Promise<boolean> {
  await page.goto("/settings?leave=document");
  await page.goBack({ waitUntil: "commit" });
  await expect(page.getByRole("heading", { level: 1, name: "端末" })).toBeVisible();
  // `pageshow` の `persisted` を、復元でも通常の読み込みでも読む（どちらの文書でも初期化の仕掛けが記録する）。
  await expect
    .poll(() => page.evaluate((key) => typeof Reflect.get(globalThis, key), RESTORED))
    .toBe("boolean");
  return page.evaluate((key) => Reflect.get(globalThis, key) === true, RESTORED);
}

test("照合の途中で文書を離れて戻ると、復元でも通常の読み込みでも、最初の段階の正しい状態になる", async ({
  page,
}) => {
  await start(page);
  await page.addInitScript((key) => {
    addEventListener("pageshow", (event: PageTransitionEvent) => {
      Reflect.set(globalThis, key, event.persisted);
    });
  }, RESTORED);
  await page.reload();
  await openAdd(page);
  await begin(page);
  await advanceTo(page, "comparing");
  const sheet = addSheet(page);
  await expect(sheet.getByRole("region", { name: "絵文字で照合する" })).toBeVisible();

  const persisted = await leaveAndReturn(page);
  test
    .info()
    .annotations.push({ type: "path", description: persisted ? "bfcache" : "normal load" });

  // どちらでも、シートは開いていて、前の照合の欄も打った値も残らない。
  await expect(sheet).toBeVisible();
  await expect(sheet.getByRole("region", { name: "絵文字で照合する" })).toHaveCount(0);
  await expect(sheet.getByLabel("照合コード（32 桁の英数字）")).toHaveValue("");
  // 前の試行のことは、止めている間も、終わった後も、シートにも一覧の上にも言わない。
  await expect(sheet.getByText(TEXT.waitStopping)).toHaveCount(0);
  await expect(sheet.getByText(TEXT.waitAdding)).toHaveCount(0);
  for (const text of [
    TEXT.added,
    TEXT.addedConfirmed,
    TEXT.stopping,
    TEXT.stopped,
    TEXT.endedUnattributed,
    TEXT.checking,
  ])
    await expect(page.getByRole("main").getByText(text, { exact: true })).toHaveCount(0);
  // 新しい照合コードで始められる。
  await sheet.getByLabel("照合コード（32 桁の英数字）").fill("cd".repeat(16));
  await expect(sheet.getByRole("button", { name: "絵文字で照合する" })).toBeEnabled();
});
