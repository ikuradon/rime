/* oxlint-disable typescript/no-unsafe-type-assertion -- Playwright の試験: ブラウザの中の値を読む */
// B1（t420 の 5 章 4）: ホーム画面に追加した iOS のアプリで、IndexedDB の readwrite が complete・error・abort の
// どれも出さなくなる。確認ページが描かれた後にそれを起こし、「拒否」を押しても、ボタンが止まったままにならず、
// 保存を確かめられなかったことと再起動の案内が出ることを、試験用のビルドの本物の配線で確かめる。
import { expect, test, type Page } from "@playwright/test";
import { useHarnessApp } from "./real-entry.ts";

const ACCOUNT = "a".repeat(64);
const DEVICE = "1".repeat(64);
const JOB = "c".repeat(64);
const DEADLINE = 4_102_444_800;
const confirmPath = `/confirm?${new URLSearchParams({ account: ACCOUNT, job: JOB, deadline: String(DEADLINE) }).toString()}`;
const NOTICE =
  "この端末の保存が応答しません。判断を保存できたかは確認できていません。アプリを終了して開き直してください。";

/** `rimeStall` を立てた後の readwrite を、イベントを一つも出さない作り物にする（abort() も無視する）。 */
async function installStall(page: Page): Promise<void> {
  await page.addInitScript(() => {
    // oxlint-disable-next-line typescript/unbound-method -- rebound to the database below
    const original = IDBDatabase.prototype.transaction;
    const counts = { stalled: 0, aborts: 0 };
    Reflect.set(globalThis, "rimeStallCounts", counts);
    IDBDatabase.prototype.transaction = function (
      this: IDBDatabase,
      stores: string | string[],
      mode?: IDBTransactionMode,
      options?: IDBTransactionOptions,
    ) {
      if (Reflect.get(globalThis, "rimeStall") !== true || mode !== "readwrite")
        return original.call(this, stores, mode, options);
      counts.stalled += 1;
      const request: object = new Proxy(
        {},
        {
          get: (_target, property) => {
            if (property === "then") return null;
            if (property === "addEventListener") return () => {};
            return () => request;
          },
        },
      );
      return {
        mode,
        error: null,
        objectStore: () => request,
        addEventListener: () => {},
        abort: () => {
          counts.aborts += 1;
        },
      } as unknown as IDBTransaction;
    };
  });
}

/** 作り物のアカウントの端末（`harness-app.ts` の `self`）を今の端末にし、SW が保存したのと同じ形の承認待ちを置く。 */
function seed(page: Page): Promise<void> {
  return page.evaluate(
    ([account, device, job, deadline]) =>
      new Promise<void>((resolve, reject) => {
        const open = indexedDB.open("rime");
        open.addEventListener("error", () => {
          reject(new Error("database unavailable"));
        });
        open.addEventListener("success", () => {
          const db = open.result;
          const tx = db.transaction(["meta", "device_accounts", "approval_mailbox"], "readwrite");
          tx.objectStore("meta").put(device, "current_device_key");
          tx.objectStore("device_accounts").put(
            { publicKey: device, accountId: account, boundAt: 0 },
            device,
          );
          tx.objectStore("approval_mailbox").put(
            {
              account,
              device,
              job,
              fence: 1,
              deadline,
              expiresAt: deadline,
              client: "d".repeat(64),
              digest: "e".repeat(64),
              display: { appName: "試しのアプリ", method: "connect" },
              phase: "ready",
              revision: 0,
              origin: location.origin,
            },
            ["shared", account, device, job],
          );
          tx.addEventListener("complete", () => {
            db.close();
            resolve();
          });
          tx.addEventListener("error", () => {
            db.close();
            reject(new Error("seed failed"));
          });
        });
      }),
    [ACCOUNT, DEVICE, JOB, DEADLINE] as const,
  );
}

test("確認ページの後で保存が応答しなくなっても、拒否の後にボタンが戻り、再起動の案内が出る", async ({
  page,
}) => {
  await useHarnessApp(page, { phase: "ready", approvals: true });
  await installStall(page);
  await page.goto("/ui-harness");
  // アプリが DB を作るのを待ってから、行を置く。
  await expect
    .poll(() =>
      page.evaluate(async () => (await indexedDB.databases()).some(({ name }) => name === "rime")),
    )
    .toBe(true);
  await seed(page);
  await page.goto(confirmPath);
  const reject = page.getByRole("button", { name: "拒否" });
  await expect(reject).toBeEnabled();
  await page.evaluate(() => {
    Reflect.set(globalThis, "rimeStall", true);
  });
  await reject.click();
  const alert = page.getByRole("alert");
  await expect(alert).toHaveText(NOTICE, { timeout: 5000 });
  await expect(reject).toBeEnabled();
  await expect(page.getByRole("button", { name: /つなぐ/u })).toBeEnabled();
  const counts = (await page.evaluate((): unknown =>
    Reflect.get(globalThis, "rimeStallCounts"),
  )) as {
    stalled: number;
    aborts: number;
  };
  expect(counts.stalled).toBeGreaterThan(0);
  expect(counts.aborts).toBeGreaterThan(0);
});
