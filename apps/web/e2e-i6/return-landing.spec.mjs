/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-member-access, typescript/no-unsafe-call, typescript/no-unsafe-argument, typescript/no-unsafe-return, typescript/strict-boolean-expressions, typescript/no-confusing-void-expression, typescript/strict-void-return -- Standalone Chromium fixture uses Playwright/CDP and SQLite values. */
// t541: a tap on a notice brings Rime to the front, and iOS does not deliver the notice's address (docs/ui-sheets.md 3.4).
// The page gets nothing but "visible". The API 2 product against the real server, Relay and service worker.
import { expect } from "@playwright/test";
import { c3Client } from "../../../packages/crypto-interop/tools/c3-client.ts";
import { button, register } from "./browser.mjs";
import { jobAfter, makeBunkerUri, stage, test } from "./flow.mjs";
import { relayUrl, webOrigin } from "./server.mjs";

/** Headless Chromium keeps every page in front, so the page is told what a phone tells it. */
const front = (page, visible) =>
  page.evaluate(
    (state) => {
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
      document.dispatchEvent(new Event("visibilitychange"));
    },
    visible ? "visible" : "hidden",
  );

/** How the page says it came to the confirmation of `job` (設定 → 診断). */
const landedBy = (page, job) =>
  page.evaluate(
    (id) =>
      new Promise((resolve, reject) => {
        const open = indexedDB.open("rime-diagnostics");
        open.addEventListener("error", () => reject(new Error("diagnostics unavailable")));
        open.addEventListener("success", () => {
          const read = open.result
            .transaction("worker_diagnostics")
            .objectStore("worker_diagnostics")
            .get("events");
          read.addEventListener("error", () => reject(new Error("diagnostics unread")));
          read.addEventListener("success", () => {
            open.result.close();
            const landed = (read.result ?? []).filter((row) => row.event === "approval-landed");
            resolve(landed.filter((row) => row.job === id).map(({ source }) => source));
          });
        });
      }),
    job,
  );

// oxlint-disable-next-line eslint/max-lines-per-function -- one app and one device go through two returns
test("a tap whose address is lost still opens its request, and it can be approved", async ({
  world,
}) => {
  const { server } = world;
  const device = await world.newDevice();
  const { page } = device;
  await register(page);
  await device.ready(server.membership()[0].key);
  await page.goto(`${webOrigin}/connect`);
  const uri = await makeBunkerUri(page);
  await expect(uri).toBeVisible();
  const client = await c3Client(await uri.inputValue(), relayUrl);
  /** The app asks for a profile while another app is in front. Rime shows the notice, and comes back without its address. */
  const askAndReturn = async () => {
    const before = server.latest(client.key)?.job;
    await front(page, false);
    await client.askKind(0);
    const job = await jobAfter(server, client, before);
    await device.deliver(job);
    await expect.poll(() => server.latest(client.key).state).toBe("awaiting_approval");
    await expect
      .poll(() =>
        page.evaluate(async (id) => {
          const registration = await navigator.serviceWorker.ready;
          return (await registration.getNotifications()).some(({ tag }) => tag.includes(id));
        }, job.job),
      )
      .toBe(true);
    await front(page, true);
    const back = Date.now();
    // 1 s for the address, then the check with the server. A loaded runner gets some room.
    await expect(page).toHaveURL(new RegExp(`/confirm\\?.*job=${job.job}`, "u"), { timeout: 4000 });
    test.info().annotations.push({ type: "landing-ms", description: String(Date.now() - back) });
    // An end page also moves on by itself, after about 3 s (NextApproval). That leaves no such row.
    await expect.poll(() => landedBy(page, job.job)).toEqual(["return"]);
  };
  const approve = async () => {
    await button(page, "今回だけ").click();
    await expect
      .poll(() => server.latest(client.key))
      .toMatchObject({ state: "completed", signed: 1 });
    await expect(page.getByText("承認しました", { exact: true })).toBeVisible();
  };
  try {
    await client.ready;
    const request = await client.connect(null);
    await device.deliver(await jobAfter(server, client));
    await expect.poll(() => client.connected(request)).toBe(true);
    await stage("from アプリ", async () => {
      await page.goto(`${webOrigin}/clients`);
      await expect(page.getByRole("heading", { level: 1, name: "接続アプリ" })).toBeVisible();
      await askAndReturn();
      await approve();
    });
    await stage("from the end page of that approval", async () => {
      await askAndReturn();
      await approve();
    });
  } finally {
    client.close();
  }
});
