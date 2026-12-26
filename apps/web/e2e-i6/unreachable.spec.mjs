/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-member-access, typescript/no-unsafe-call, typescript/no-unsafe-argument, typescript/no-unsafe-return, typescript/strict-boolean-expressions, typescript/no-confusing-void-expression, typescript/strict-void-return -- Standalone Chromium fixture uses Playwright/CDP and SQLite values. */
// t568: the connection is lost while a request waits, and the user taps its notice (docs/architecture.md 5.2). The files
// of the confirmation were never loaded. Then t569: the same, but the system loads the document anew for the notice, or
// the user taps a notice while the page of the worker is open. The API 2 product against the real server, Relay and
// service worker.
import { createHash } from "node:crypto";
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

/** The browser has no command for a click on a notice, so the worker gets the event of its own notice. */
const tap = (context, job) =>
  context.serviceWorkers()[0].evaluate(async (id) => {
    const notice = (await self.registration.getNotifications()).find(({ tag }) => tag.includes(id));
    const work = [];
    const event = new ExtendableEvent("notificationclick");
    Object.defineProperties(event, {
      notification: { value: notice },
      waitUntil: { value: (promise) => void work.push(promise) },
    });
    self.dispatchEvent(event);
    await Promise.allSettled(work);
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
  /** A request that waits for the user, and the address of its notice. */
  const waiting = async (content) => {
    const { request, job } = await requestSignature(server, client, content, 0);
    await device.deliver(job);
    await expect.poll(() => server.latest(client.key).state).toBe("awaiting_approval");
    await expect.poll(() => tappedAddress(page, job.job)).not.toBeNull();
    return { request, job, address: await tappedAddress(page, job.job) };
  };
  const user = () => server.keys().find(({ purpose }) => purpose === "user").key;
  /** What the confirmation shows of the event: this hash of its content (NIP-01). */
  const eventId = ({ draft: { created_at: at, kind, tags, content } }) =>
    createHash("sha256")
      .update(JSON.stringify([0, user(), at, kind, tags, content]))
      .digest("hex");
  const approve = async (request) => {
    await button(page, "今回だけ").click();
    await expect(page.getByText("承認しました", { exact: true })).toBeVisible();
    await verifySignature(server, client, request, user());
  };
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
    const { request, job, address } = await waiting("Unreachable");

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
      await approve(request);
    });
    await stage(
      "lost again: the notice loads the document, and Rime comes back by itself",
      async () => {
        await front(page, false);
        const next = await waiting("Started unreachable");
        server.lose(true);
        await front(page, true);
        await page.goto(`${webOrigin}/${next.address}`);
        await expect(page.locator("#rime-offline")).toBeVisible();
        await expect(page).toHaveURL(`${webOrigin}/${next.address}`);
        server.lose(false);
        await client.reconnect();
        await approve(next.request);
      },
    );
    await front(page, false);
    const older = await waiting("The older of two");
    const newer = await waiting("The newer of two");
    /** The page of the worker is at `start`, the user taps the notice of `chosen`, and the connection comes back. */
    const tapAt = async (start, chosen) => {
      server.lose(true);
      await front(page, true);
      await page.goto(`${webOrigin}${start}`);
      await expect(page.locator("#rime-offline")).toBeVisible();
      await tap(device.context, chosen.job.job);
      server.lose(false);
      await client.reconnect();
      await expect(button(page, "今回だけ")).toBeVisible();
      await expect(page).toHaveURL(new RegExp(`/confirm\\?.*job=${chosen.job.job}`, "u"));
      await expect(page.getByText(`イベント ID ${eventId(chosen.request)}`)).toBeVisible();
      for (const { job: asked } of [older, newer])
        expect(server.stateOf(asked.job)).toBe("awaiting_approval");
    };
    // Left alone, ホーム opens the newest request, and only after five minutes: the page loaded itself a moment ago.
    await stage("lost at ホーム: the notice that is tapped opens", () =>
      tapAt("/", older),
    );
    await stage("lost at one request: the notice of the other opens that one", async () => {
      // As if those five minutes had passed: left alone, the page opens the older request again at once.
      await page.evaluate(() => {
        sessionStorage.removeItem("rime.offline-reload");
      });
      await tapAt(`/${older.address}`, newer);
      await approve(newer.request);
      expect(server.stateOf(older.job.job)).toBe("awaiting_approval");
    });
  } finally {
    client.close();
  }
});
