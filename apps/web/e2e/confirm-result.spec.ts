/* oxlint-disable typescript/no-unsafe-type-assertion -- Playwright の試験: ブラウザの中の試しの仕掛けを読む */
// 承認画面の待ち時間・結果・次の依頼。本物の入口の確認ページを、版 2 の作り物のアカウント（`approvals: true`）で動かす。
// 承認待ちの行は箱に直接置き、サーバの答えと権限の記録は `harness-approvals.ts` の仕掛けで置く。
import { expect, test, type Page } from "@playwright/test";
import { iPhone, useHarnessApp } from "./real-entry.ts";

const ACCOUNT = "a".repeat(64);
const JOB = "c".repeat(64);
const OTHER = "f".repeat(64);
const DEADLINE = 4_102_444_800;
const confirmPath = (job: string) =>
  `/confirm?${new URLSearchParams({ account: ACCOUNT, job, deadline: String(DEADLINE) }).toString()}`;

test.use(iPhone);

function hook(page: Page, name: string, ...args: unknown[]): Promise<void> {
  return page.evaluate(
    ([key, values]) => {
      const hooks = Reflect.get(globalThis, "rimeUiHarness") as Record<
        string,
        (...rest: unknown[]) => unknown
      >;
      hooks[key]?.(...values);
    },
    [name, args] as const,
  );
}

/** SW の push が保存するのと同じ形の行を、承認待ちの箱に置く。 */
function put(page: Page, job: string, until = DEADLINE): Promise<void> {
  return page.evaluate(
    ([id, account, deadline]) =>
      new Promise<void>((resolve, reject) => {
        const device = "1".repeat(64);
        const open = indexedDB.open("rime");
        open.addEventListener("error", () => {
          reject(new Error("mailbox unavailable"));
        });
        open.addEventListener("success", () => {
          const db = open.result;
          const transaction = db.transaction("approval_mailbox", "readwrite");
          transaction.objectStore("approval_mailbox").put(
            {
              account,
              device,
              job: id,
              fence: 1,
              deadline,
              expiresAt: deadline,
              client: "d".repeat(64),
              digest: "e".repeat(64),
              display: { appName: "試しのアプリ", method: "connect" },
              phase: "ready",
            },
            ["shared", account, device, id],
          );
          transaction.addEventListener("complete", () => {
            db.close();
            resolve();
          });
          transaction.addEventListener("error", () => {
            reject(new Error("mailbox write failed"));
          });
        });
      }),
    [job, ACCOUNT, until] as const,
  );
}

async function start(page: Page): Promise<void> {
  await useHarnessApp(page, { phase: "ready", approvals: true });
  await page.goto("/notifications");
  await expect
    .poll(() =>
      page.evaluate(() => {
        const hooks = Reflect.get(globalThis, "rimeUiHarness") as
          | Record<string, () => boolean>
          | undefined;
        return hooks?.["watching"]?.();
      }),
    )
    .toBe(true);
}

/** 同じ文書のまま確認ページへ移る（仕掛けで置いた記録を残す）。 */
async function visit(page: Page, job: string): Promise<void> {
  await page.evaluate((href) => {
    const link = document.createElement("a");
    link.href = href;
    document.body.append(link);
    link.click();
  }, confirmPath(job));
  await expect(page).toHaveURL(new RegExp(`job=${job}`, "u"));
}

const waitButton = (page: Page) => page.getByRole("button", { name: /^つなぐ/u });
const warning = (page: Page) =>
  page.getByText("アプリは、もう応答を待つのをやめているかもしれません");

test("依頼からの時間を出し、30 秒を過ぎたらアプリが待つのをやめた可能性を、ボタンを動かさずに伝える", async ({
  page,
}) => {
  await start(page);
  await put(page, JOB);
  // 受付は 27 秒前、最初の待ちの記録は今（起こし直しで記録が遅れた形）。受付から数える。
  await hook(page, "arrived", JOB, 27, 0);
  await visit(page, JOB);
  await expect(page.getByTestId("request-age")).toContainText(/届いてから 2\d 秒/u);
  await expect(waitButton(page)).toBeEnabled();
  await expect(warning(page)).toBeHidden();
  const before = await waitButton(page).boundingBox();
  await expect(warning(page)).toBeVisible({ timeout: 8000 });
  await expect(page.getByText("承認はまだできます")).toBeVisible();
  await expect(waitButton(page)).toBeEnabled();
  expect(await waitButton(page).boundingBox()).toEqual(before);
});

test("受付の期限を過ぎたら、承認はまだできるとは言わない", async ({ page }) => {
  await start(page);
  await put(page, JOB, Math.floor(Date.now() / 1000) + 4);
  await hook(page, "arrived", JOB, 60, 60);
  await visit(page, JOB);
  await expect(warning(page)).toBeVisible();
  await expect(page.getByText("受付期限を過ぎました")).toBeVisible({ timeout: 8000 });
  expect(await warning(page).isVisible()).toBe(false);
});

for (const [result, text] of [
  ["ok", "承認しました"],
  ["denied", "拒否しました"],
] as const) {
  test(`終わりの画面は「${text}」と言う`, async ({ page }) => {
    await start(page);
    await hook(page, "end", JOB, result);
    await visit(page, JOB);
    await expect(page.getByRole("status").filter({ hasText: text })).toBeVisible();
  });
}

test("結果の画面で次の依頼が来たら、ボタンを出してから自分で開き、判断のボタンは少しの間押せない", async ({
  page,
}) => {
  await start(page);
  await hook(page, "end", JOB, "ok");
  await visit(page, JOB);
  await expect(page.getByText("承認しました")).toBeVisible();
  await expect(page.getByRole("button", { name: "次の依頼を確認する" })).toHaveCount(0);
  // 照合の答えが保留の時間より遅くても、フォームを出した時点では押せない。
  await hook(page, "delayOutcome", OTHER, 1500);
  await put(page, OTHER);
  await expect(page.getByRole("button", { name: "次の依頼を確認する" })).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`job=${OTHER}`, "u"), { timeout: 8000 });
  await waitButton(page).waitFor();
  expect(await waitButton(page).isDisabled()).toBe(true);
  await expect(waitButton(page)).toBeEnabled();
});

test("期限切れの画面の「次の依頼を確認する」で、待っている依頼に進める", async ({ page }) => {
  await start(page);
  await hook(page, "setOutcome", JOB, {
    job_id: JOB,
    state: "expired_with_response",
    approval_deadline: 1,
    response_fence: 1,
    response_event_id: "9".repeat(64),
    session_applied: false,
  });
  await put(page, OTHER);
  await visit(page, JOB);
  await expect(page.getByRole("status").filter({ hasText: "期限切れ" })).toBeVisible();
  await page.getByRole("button", { name: "次の依頼を確認する" }).click();
  await expect(page).toHaveURL(new RegExp(`job=${OTHER}`, "u"));
  await expect(waitButton(page)).toBeEnabled();
});
