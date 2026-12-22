/* oxlint-disable eslint/max-lines -- One phone and its model serve one long journey. */
/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-member-access, typescript/no-unsafe-call, typescript/no-unsafe-argument, typescript/no-unsafe-return, typescript/strict-boolean-expressions, typescript/no-confusing-void-expression, typescript/strict-void-return -- Standalone Chromium fixture uses Playwright/CDP values. */
import { expect } from "@playwright/test";
import { bunkerApp } from "../../../packages/crypto-interop/tools/bunker-app.ts";
import { button, device, historyOn, pair, register } from "./browser.mjs";
import { makeBunkerUri, stage, test } from "./flow.mjs";
import { pushReceiver } from "./push-receiver.mjs";
import { webOrigin } from "./server.mjs";

const RECEIVED = "要求を受け取りました。開くと状況を確認できます";
const AUTOMATIC = "要求を自動処理しました";
const REFUSED = "Rime が要求を自動で断りました";
const NEEDED = /の承認が必要です$/u;
/** Added to each of the 20 requests for one answer: about 2.5 s in all, where a real phone needs 2.2 to 4.4 s. */
const PHONE_MS = 100;

/**
 * Runs in the service worker: what WebKit's source says about notices on iOS. A notice never replaces another one, also
 * with the same tag, and `close()` does nothing in its first 30 s. It is a model: only an iPhone shows the real list.
 */
// oxlint-disable-next-line eslint/max-lines-per-function -- the browser serializes one self-contained function
function iosNotices() {
  const shown = [];
  const pushes = [];
  const phone = { shown, pushes, delay: 0, ahead: 0, offline: undefined, lostWait: false };
  self.phone = phone;
  const clock = Date.now.bind(Date);
  Date.now = () => clock() + phone.ahead;
  const send = self.fetch.bind(self);
  let waits = 0;
  self.fetch = async (input, init) => {
    const url = String(input?.url ?? input);
    await new Promise((done) => {
      setTimeout(done, phone.delay);
    });
    if (phone.offline !== undefined && url.endsWith(phone.offline)) throw new TypeError("offline");
    const wait =
      phone.lostWait &&
      init?.body instanceof Uint8Array &&
      new TextDecoder().decode(init.body).includes('"defer"');
    // The server records the wait. Its reply and the next look at the request never arrive.
    if (!wait && !(waits > 0 && phone.lostWait)) return send(input, init);
    waits += 1;
    if (wait) await send(input, init);
    throw new TypeError("reply lost");
  };
  const extend = ExtendableEvent.prototype.waitUntil;
  const open = new Map();
  ExtendableEvent.prototype.waitUntil = function waitUntil(work) {
    if (this.type === "push") {
      const push = open.get(this) ?? { start: Date.now(), pending: 0 };
      if (!open.has(this)) pushes.push(push);
      open.set(this, push);
      push.pending += 1;
      const settled = () => {
        push.pending -= 1;
        push.end = Date.now();
      };
      Promise.resolve(work).then(settled, settled);
    }
    return extend.call(this, work);
  };
  Object.defineProperties(self.registration, {
    showNotification: {
      value: (title, { body, tag = "", silent = false, navigate, data } = {}) => {
        shown.push({
          title,
          body,
          tag,
          silent,
          navigate,
          data: structuredClone(data),
          at: Date.now(),
        });
        return Promise.resolve();
      },
    },
    getNotifications: {
      value: ({ tag } = {}) =>
        Promise.resolve(
          shown
            .filter((notice) => !notice.closed && (tag === undefined || notice.tag === tag))
            .map((notice) => ({
              title: notice.title,
              body: notice.body,
              tag: notice.tag,
              data: notice.data,
              close() {
                if (Date.now() - notice.at >= 30_000) notice.closed = true;
              },
            })),
        ),
    },
  });
}

async function phoneWithPush(browser, server, receiver) {
  const { address, mailbox } = receiver.subscribe();
  const phone = await device(browser, {
    pushAddress: () => address,
    subscribed: server.subscribed,
  });
  const worker = () => phone.context.serviceWorkers()[0];
  const jobs = () => mailbox.received.filter(({ type }) => type === "job").length;
  const read = () =>
    worker().evaluate(() => ({ shown: self.phone.shown, pushes: self.phone.pushes }));
  return {
    ...phone,
    mailbox,
    read,
    set: (values) => worker().evaluate((next) => void Object.assign(self.phone, next), values),
    async receive(key) {
      await phone.ready(key);
      await worker().evaluate(iosNotices);
      mailbox.deliver = ({ type, account_id: account, job_id: job, deadline }) =>
        type === "job" ? phone.deliver({ account, job, deadline }) : undefined;
    },
    received: jobs,
    /** At least one push more than `before` came, and every push has ended. Returns the notices since `from`. */
    async settled(from = 0, before = 0) {
      await expect
        .poll(async () => {
          const { pushes } = await read();
          return (
            jobs() > before &&
            pushes.length === jobs() &&
            pushes.every(({ pending }) => pending === 0)
          );
        })
        .toBe(true);
      return (await read()).shown.slice(from);
    },
    count: async () => (await read()).shown.length,
    left: async () => (await read()).shown.filter(({ closed }) => !closed).map(({ body }) => body),
    close: () => phone.page.goto("about:blank"),
    open: (url = webOrigin) => phone.page.goto(url),
  };
}

// 履歴 counts the app's own connection as automatic too.
const used = expect.stringContaining("署名");

const bodies = (notices) => notices.map(({ body }) => body);

const once = (page) => page.getByRole("button", { name: /今回だけ/u });

/** iOS withdraws the subscription of a page whose pushes end without a notice. */
async function everyPushShowedOne(phone) {
  const { shown, pushes } = await phone.read();
  const silent = pushes.filter(
    ({ start, end }) => !shown.some(({ at }) => at >= start && at <= end),
  );
  expect({ pushes: pushes.length > 0, silent }).toEqual({ pushes: true, silent: [] });
}

/** The news of a connection stays: it leads to the place where the user cuts off an unwanted app. */
const waiting = async (phone) =>
  (await phone.left()).filter((body) => !body.includes("がつながりました"));

// oxlint-disable-next-line eslint/max-lines-per-function -- one phone goes through every kind of request in order
test("a request leaves one true notice on the phone, and none once it has ended", async ({
  browser,
  world,
}) => {
  const { server } = world;
  const receiver = await pushReceiver();
  const phone = await phoneWithPush(browser, server, receiver);
  const other = await phoneWithPush(browser, server, receiver);
  let app;
  /** Sends a request while Rime is closed. Returns the app's answer, and the notices and pushes since then. */
  const ask = async (kind) => {
    await phone.set({ delay: PHONE_MS });
    const from = await phone.count();
    const before = phone.received();
    return {
      answer: app.sign(kind, "notices"),
      notices: () => phone.settled(from, before),
      pushes: () => phone.received() - before,
    };
  };
  /** Opens the notice, as the user's tap does, and answers the request: by default, allows it once. */
  const allow = async ({ page }, { navigate }, choice = once(page)) => {
    // The slow phone matters until the notice shows. The rest runs at full speed.
    await phone.set({ delay: 0 });
    await page.goto(navigate);
    await expect(page.getByText("要求の状態を確認しています。").or(choice)).toBeVisible();
    await choice.click({ timeout: 10_000 });
  };
  try {
    const owner = await stage("a phone with push, and an app", async () => {
      await register(phone.page);
      const [{ key }] = server.membership();
      await phone.receive(key);
      await phone.open(`${webOrigin}/connect`);
      const uri = await makeBunkerUri(phone.page);
      await expect(uri).toBeVisible();
      app = await bunkerApp(await uri.inputValue());
      await phone.settled();
      await phone.close();
      return key;
    });

    await stage("a request that Rime handles by itself never asks for the user", async () => {
      const { answer, notices } = await ask(1);
      expect(await answer).toBe("signed");
      expect(bodies(await notices())).toEqual([AUTOMATIC]);
    });

    await stage("a request that Rime refuses says so", async () => {
      const { answer, notices } = await ask(24_133);
      expect(await answer).not.toBe("signed");
      expect(bodies(await notices())).toEqual([REFUSED]);
    });

    await stage("an approval is one notice, and no later push adds another", async () => {
      const { answer, notices, pushes } = await ask(20);
      const [notice] = await notices();
      expect(notice.body).toMatch(NEEDED);
      await allow(phone, notice);
      expect(await answer).toBe("signed");
      expect(await notices()).toHaveLength(1);
      // The server announces the approval to the other devices, not to the one that asked.
      expect(pushes()).toBe(1);
      await phone.close();
    });

    await stage("a request that the user refuses", async () => {
      const { answer, notices } = await ask(20);
      const [notice] = await notices();
      await allow(phone, notice, button(phone.page, "拒否"));
      expect(await answer).not.toBe("signed");
      await phone.close();
    });

    await stage("the approval also shows when the server's reply to the wait is lost", async () => {
      await phone.set({ lostWait: true });
      const { answer, notices } = await ask(20);
      const [notice, ...more] = await notices();
      await phone.set({ lostWait: false });
      expect([notice.body, more]).toEqual([expect.stringMatching(NEEDED), []]);
      await allow(phone, notice);
      expect(await answer).toBe("signed");
      await phone.close();
    });

    await stage(
      "an unknown result is neutral, and opening it fetches the request at once",
      async () => {
        await phone.set({ offline: "/claim" });
        const { answer, notices } = await ask(20);
        const [notice, ...more] = await notices();
        await phone.set({ offline: undefined });
        expect([notice.body, more]).toEqual([RECEIVED, []]);
        await allow(phone, notice);
        expect(await answer).toBe("signed");
        await phone.settled();
      },
    );

    // Before the pairing: a new device starts a new epoch of the log, which confirms the history so far.
    await stage("Rime lists what it handled while it was closed, and the last use", async () => {
      expect(await historyOn(phone.page)).toEqual({ automatic: 2, allowed: 3, denied: 2, used });
    });

    await stage("a request that another device answers", async () => {
      await phone.open();
      await pair(phone.page, other.page);
      const paired = server.membership().find(({ key, kit }) => key !== owner && kit === null);
      await other.receive(paired.key);
      await Promise.all([phone.close(), other.close()]);
      const { deliver } = other.mailbox;
      const from = await phone.count();
      // The phone takes the request. The other device hears of it once the phone has asked.
      other.mailbox.deliver = async (message) => {
        await expect.poll(phone.count).toBeGreaterThan(from);
        await deliver(message);
      };
      const { answer, notices } = await ask(20);
      const [notice] = await notices();
      expect(notice.body).toMatch(NEEDED);
      await other.settled();
      await allow(other, notice);
      expect(await answer).toBe("signed");
      expect(await notices()).toHaveLength(1);
      await other.settled();
    });

    await stage("every push ended with a notice", () =>
      Promise.all([everyPushShowedOne(phone), everyPushShowedOne(other)]),
    );

    await stage("opening Rime minutes later leaves no notice of an ended request", async () => {
      await Promise.all(
        [phone, other].map(async (one) => {
          await one.close();
          await one.set({ ahead: 180_000 });
          expect(await waiting(one)).not.toEqual([]);
          await one.open();
          await expect.poll(() => waiting(one), { timeout: 10_000 }).toEqual([]);
        }),
      );
    });

    await stage("both devices list the same, also what the other one handled", async () => {
      const seen = await Promise.all([historyOn(phone.page), historyOn(other.page)]);
      const handled = { automatic: 2, allowed: 4, denied: 2, used };
      expect(seen).toEqual([handled, handled]);
    });
  } finally {
    app?.close();
    await Promise.all([phone.context.close(), other.context.close()]);
    await receiver.close();
  }
});
