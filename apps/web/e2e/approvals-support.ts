/* oxlint-disable typescript/no-unsafe-type-assertion -- Playwright の試験: ブラウザの中の値を読む */
// 版 2 の作り物のアカウントの承認待ちの箱に、SW の push が保存したのと同じ形の行を置く手順（approval-poll と return-landing）。
import { expect, type Page } from "@playwright/test";
import { useHarnessApp, type HarnessApp } from "./real-entry.ts";

export const ACCOUNT = "a".repeat(64);
export const JOB = "c".repeat(64);
export const DEADLINE = 4_102_444_800;
export const confirmPath = `/confirm?${new URLSearchParams({ account: ACCOUNT, job: JOB, deadline: String(DEADLINE) }).toString()}`;
export const confirmPage = new RegExp(`${confirmPath.replaceAll("?", "\\?")}$`, "u");

export interface Row {
  event: string;
  job?: string;
  trigger?: string;
  surface?: string;
  source?: string;
  result?: string;
}

export function hookCall(page: Page, name: string, ...args: unknown[]): Promise<unknown> {
  return page.evaluate(
    async ([key, values]) => {
      const hooks = Reflect.get(globalThis, "rimeUiHarness") as
        | Record<string, (...rest: unknown[]) => unknown>
        | undefined;
      return await hooks?.[key]?.(...values);
    },
    [name, args] as const,
  );
}

/**
 * 承認待ちの箱（IndexedDB の `approval_mailbox`）に、SW の push が保存するのと同じ形の行を書く・消す。
 * 作り物のアカウントの端末の鍵は `harness-app.ts` の `self`（`1` の 64 桁）。
 */
export function mailbox(
  page: Page,
  job: string,
  phase: "ready" | "submitted" | "remove",
  until = DEADLINE,
): Promise<void> {
  return page.evaluate(
    ([id, account, deadline, kind]) =>
      new Promise<void>((resolve, reject) => {
        const device = "1".repeat(64);
        const key = ["shared", account, device, id];
        const open = indexedDB.open("rime");
        open.addEventListener("error", () => {
          reject(new Error("mailbox unavailable"));
        });
        open.addEventListener("success", () => {
          const db = open.result;
          const transaction = db.transaction("approval_mailbox", "readwrite");
          const store = transaction.objectStore("approval_mailbox");
          if (kind === "remove") store.delete(key);
          else
            store.put(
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
                phase: kind,
              },
              key,
            );
          transaction.addEventListener("complete", () => {
            db.close();
            resolve();
          });
          transaction.addEventListener("error", () => {
            db.close();
            reject(new Error("mailbox write failed"));
          });
        });
      }),
    [job, ACCOUNT, until, phase] as const,
  );
}

export const put = (page: Page, job = JOB, until = DEADLINE) => mailbox(page, job, "ready", until);
export const submit = (page: Page) => mailbox(page, JOB, "submitted");
export const outcomeRequests = async (page: Page) =>
  (await hookCall(page, "outcomeRequests")) as number;

export function rows(page: Page): Promise<Row[]> {
  return page.evaluate(async () => {
    // まだ無い DB を開いて作らない（アプリの版の更新を妨げない）。B1: 診断の記録は専用の DB にある。
    if (!(await indexedDB.databases()).some(({ name }) => name === "rime-diagnostics")) return [];
    return new Promise<Row[]>((resolve, reject) => {
      const open = indexedDB.open("rime-diagnostics");
      open.addEventListener("error", () => {
        reject(new Error("diagnostics unavailable"));
      });
      open.addEventListener("success", () => {
        const db = open.result;
        if (!db.objectStoreNames.contains("worker_diagnostics")) {
          db.close();
          resolve([]);
          return;
        }
        const request = db
          .transaction("worker_diagnostics", "readonly")
          .objectStore("worker_diagnostics")
          .get("events");
        request.addEventListener("success", () => {
          db.close();
          resolve((request.result as Row[] | undefined) ?? []);
        });
      });
    });
  });
}

/** 見張りが起動して、空の箱を一度読み終えるまで待つ。 */
export async function watching(page: Page): Promise<void> {
  await expect.poll(() => hookCall(page, "watching")).toBe(true);
  // 起動の読み（start）が終わるだけの間。
  await page.waitForTimeout(300);
}

export async function start(
  page: Page,
  path: string,
  config: Partial<HarnessApp> = {},
): Promise<void> {
  await useHarnessApp(page, { phase: "ready", approvals: true, ...config });
  await page.goto(path);
  await watching(page);
}

export async function hide(page: Page, hidden: boolean): Promise<void> {
  // Chromium の headless は前面のまま。ページの見え方（visibilityState）を差し替えて、その通知を送る。
  await page.evaluate((value) => {
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => (value ? "hidden" : "visible"),
    });
    document.dispatchEvent(new Event("visibilitychange"));
  }, hidden);
}
