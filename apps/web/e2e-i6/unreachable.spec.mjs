/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-member-access, typescript/no-unsafe-call, typescript/no-unsafe-argument, typescript/no-unsafe-return, typescript/strict-boolean-expressions, typescript/no-confusing-void-expression, typescript/strict-void-return -- Standalone Chromium fixture uses Playwright/CDP and SQLite values. */
// t568: the connection is lost while a request waits, and the user taps its notice (docs/architecture.md 5.2). The files
// of the confirmation were never loaded. The API 2 product against the real server, Relay and service worker.
import { expect } from "@playwright/test";
import { c3Client } from "../../../packages/crypto-interop/tools/c3-client.ts";
import { button, front, link, register } from "./browser.mjs";
import {
  jobAfter,
  makeBunkerUri,
  requestSignature,
  stage,
  test,
  verifySignature,
} from "./flow.mjs";
import { relayUrl, webOrigin } from "./server.mjs";

const NO_APPS = /まだアプリはありません/u;

/** The address that iOS opens when the user taps the notice of this request. */
const tappedAddress = (page, job) =>
  page.evaluate(async (id) => {
    const registration = await navigator.serviceWorker.ready;
    const notice = (await registration.getNotifications()).find(({ tag }) => tag.includes(id));
    return notice === undefined ? null : `#approve&${notice.data.url.split("?")[1]}`;
  }, job);

// oxlint-disable-next-line eslint/max-lines-per-function -- one request from the loss of the connection to its answer
test("a notice tapped without a connection: once it is back, the request can be approved", async ({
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
  try {
    await client.ready;
    const connected = await client.connect(null);
    await device.deliver(await jobAfter(server, client));
    await expect.poll(() => client.connected(connected)).toBe(true);

    // A new document: of the pages, only アプリ and ホーム are loaded.
    await page.goto(`${webOrigin}/clients`);
    await expect(page.getByTestId("status")).toHaveText("接続中");
    await link(page, "ホーム").click();
    const home = page.getByRole("heading", { level: 1, name: "ホーム" });
    await expect(home).toBeVisible();
    await front(page, false);
    const { request, job } = await requestSignature(server, client, "Unreachable", 0);
    await device.deliver(job);
    await expect.poll(() => server.latest(client.key).state).toBe("awaiting_approval");
    await expect.poll(() => tappedAddress(page, job.job)).not.toBeNull();
    const address = await tappedAddress(page, job.job);

    await stage("lost: アプリ does not say that there are none", async () => {
      server.lose(true);
      await front(page, true);
      await link(page, "アプリ").click();
      await expect(page.getByText("アプリの一覧を読めませんでした。")).toBeVisible();
      await expect(page.getByText(NO_APPS)).toHaveCount(0);
      await link(page, "ホーム").click();
      await expect(home).toBeVisible();
    });
    await stage("lost: the notice is tapped", async () => {
      await page.evaluate((hash) => {
        location.hash = hash;
      }, address);
      await expect(
        page.getByRole("heading", { level: 1, name: "Rime につながりません" }),
      ).toBeVisible();
      await expect(page).toHaveURL(new RegExp(`/confirm\\?.*job=${job.job}`, "u"));
      await button(page, "もう一度読み込む").click();
      await expect(page.getByText("まだつながりません。")).toBeVisible();
    });
    await stage("back: the request opens by itself, and the app gets its answer", async () => {
      server.lose(false);
      await client.reconnect();
      await button(page, "今回だけ").click();
      await expect(page.getByText("承認しました", { exact: true })).toBeVisible();
      const user = server.keys().find(({ purpose }) => purpose === "user").key;
      await verifySignature(server, client, request, user);
    });
  } finally {
    client.close();
  }
});
