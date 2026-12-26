// oxlint-disable eslint/max-lines -- どの試験も、接続を切れる自分のサーバーと、入れ終えた SW を同じ仕掛けで持つ
// t569（docs/architecture.md 5.2 の「つながらないままの起動」）: ビルドした SW そのものが、つながらない起動にどう応えるか。
// 接続を本当に切るので、サーバーは試験ごとに持つ。CI は Chromium だけ。ほかのブラウザでも同じ試験を手元で動かせるように、
// CDP は使わない。`RIME_OFFLINE_BUILD` で、別のビルドを試せる。
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { expect, test as base, type Page } from "@playwright/test";
import { serveRimeOrigin } from "../../../packages/crypto-interop/tools/rime-origin.ts";

const root = resolve(process.env["RIME_OFFLINE_BUILD"] ?? "../../target/ui-harness/build");
const ADDRESS = "/confirm?x=3#job=abc";
/** 同じ画面から、別の文書として開くためのアドレス。 */
const OTHER = "/confirm?x=4#job=abc";
const TITLE = "Rime につながりません";
const VERSION = "/_app/version.json";

type Answer = (request: IncomingMessage, response: ServerResponse) => void;
interface Site {
  origin: string;
  /** 配る SW。書き換えると、ブラウザは新しい版として入れる。 */
  worker: string;
  /** `/other/` の下だけを持つ、もう一つの SW。 */
  other: string;
  /** 届いた要求。`document` は文書の読み込み。 */
  asked: { path: string | undefined; document: boolean; headers: IncomingHttpHeaders }[];
  /** 文書の読み込みへの応答。無ければ製品のファイル。 */
  documents: Answer | undefined;
  /** すべての要求への状態。手前のものが、製品の代わりに答える。 */
  edge: number | undefined;
  /** 接続を拒否する。 */
  cut: () => Promise<void>;
  back: () => Promise<void>;
}

async function freePort(): Promise<number> {
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const address = probe.address();
  probe.close();
  await once(probe, "close");
  if (address === null || typeof address === "string") throw new Error("no port");
  return address.port;
}

const test = base.extend<{ before: string; site: Site }>({
  // SW の前に置く文。試験が、壊れた環境や計算中の SW を作る。
  before: ["", { option: true }],
  site: async ({ context, before }, use) => {
    const port = await freePort();
    const worker = await readFile(join(root, "service-worker.js"), "utf8");
    const server = serveRimeOrigin({ listen: `127.0.0.1:${port}`, upstream: "127.0.0.1:9", root });
    const files = server.listeners("request")[0];
    await once(server, "listening");
    const site: Site = {
      origin: `http://localhost:${port}`,
      worker: before + worker,
      other: "",
      asked: [],
      documents: undefined,
      edge: undefined,
      async cut() {
        server.close();
        server.closeAllConnections();
        await once(server, "close");
      },
      async back() {
        server.listen(port, "127.0.0.1");
        await once(server, "listening");
      },
    };
    server.removeAllListeners("request");
    server.on("request", (request: IncomingMessage, response: ServerResponse) => {
      const document = request.headers["sec-fetch-mode"] === "navigate";
      site.asked.push({ path: request.url, document, headers: request.headers });
      if (site.edge !== undefined) response.writeHead(site.edge).end("edge");
      else if (document && site.documents !== undefined) site.documents(request, response);
      else if (request.url === "/service-worker.js" || request.url === "/other/worker.js")
        response
          .writeHead(200, { "content-type": "text/javascript", "cache-control": "no-cache" })
          .end(request.url === "/other/worker.js" ? site.other : site.worker);
      else files?.call(server, request, response);
    });
    const page = await context.newPage();
    await page.goto(site.origin);
    await page.evaluate(() =>
      navigator.serviceWorker.register("/service-worker.js", { type: "module" }),
    );
    await expect
      .poll(() => page.evaluate(() => navigator.serviceWorker.controller?.state))
      .toBe("activated");
    await page.close();
    site.asked.length = 0;
    await use(site);
    server.close();
    server.closeAllConnections();
  },
});

const builtIn = (page: Page) => page.getByRole("heading", { level: 1, name: TITLE });
const again = (page: Page) => page.getByRole("button", { name: "もう一度読み込む" });
/** Rime 自身の HTML。中のエラーの画面も同じ見出しを持つので、文書で見分ける。 */
const rime = (page: Page) => page.locator("script[src^='/_app/'], link[href^='/_app/']").first();
const documents = (site: Site) => site.asked.filter(({ document }) => document);

test("つながらないまま開くと内蔵の画面が出て、つながると、# の後ろまで同じアドレスで開き直す", async ({
  page,
  site,
}) => {
  const refused: string[] = [];
  page.on("console", (message) => {
    if (/Content.Security.Policy/iu.test(message.text())) refused.push(message.text());
  });
  await site.cut();
  const response = await page.goto(site.origin + ADDRESS);
  await expect(builtIn(page)).toBeVisible();
  await expect(page).toHaveURL(site.origin + ADDRESS);
  const { "content-security-policy": policy, "cache-control": cache } = response?.headers() ?? {};
  expect(policy).toMatch(/^default-src 'none'; script-src 'nonce-[^']+'; style-src 'nonce-/u);
  expect(cache).toBe("no-store");
  await again(page).click();
  await expect(page.getByText("まだつながりません。")).toBeVisible();
  await expect(page).toHaveURL(site.origin + ADDRESS);
  expect(await page.evaluate(() => sessionStorage.length)).toBe(0);
  expect(refused).toEqual([]);

  await site.back();
  await expect(rime(page)).toBeAttached({ timeout: 15_000 });
  await expect(page).toHaveURL(site.origin + ADDRESS);
  // HTML はどこにも残さない（#227）。
  const kept = await page.evaluate(async () => {
    const stores = await Promise.all((await caches.keys()).map((name) => caches.open(name)));
    const answers = await Promise.all(stores.map((store) => store.matchAll()));
    return answers.flat().map((answer) => answer.headers.get("content-type"));
  });
  expect(kept.filter((type) => type?.includes("html") === true)).toEqual([]);
});

test("サーバーの応答は、4xx も転送もそのまま届き、一度だけ尋ねる", async ({ page, site }) => {
  const html = await readFile(join(root, "index.html"), "utf8");
  const own = await page.goto(site.origin + ADDRESS);
  expect(own?.status()).toBe(200);
  expect(own?.headers()["cache-control"]).toBe("no-store");
  expect(await own?.text()).toBe(html);
  expect(documents(site)).toHaveLength(1);
  // SW の起動を待たずに、ブラウザが先に尋ねている。
  expect(documents(site)[0]?.headers["service-worker-navigation-preload"]).toBe("true");

  for (const [status, address] of [
    [404, OTHER],
    [403, ADDRESS],
  ] as const) {
    site.documents = (_request, response) => {
      response.writeHead(status, { "content-type": "text/html", "x-from": "proxy" });
      response.end(`<h1>${status} of a proxy</h1>`);
    };
    // oxlint-disable-next-line eslint/no-await-in-loop -- 一つのページで順に開く
    const answer = await page.goto(site.origin + address);
    expect(answer?.status()).toBe(status);
    expect(answer?.headers()["x-from"]).toBe("proxy");
    // oxlint-disable-next-line eslint/no-await-in-loop -- 同上
    await expect(page.getByRole("heading")).toHaveText(`${status} of a proxy`);
  }

  site.documents = (request, response) => {
    if (request.url === "/moved")
      response.writeHead(200, { "content-type": "text/html" }).end("moved");
    else response.writeHead(302, { location: "/moved" }).end();
  };
  await page.goto(site.origin + OTHER);
  await expect(page).toHaveURL(site.origin + "/moved#job=abc");
  await expect(page.locator("body")).toHaveText("moved");
});

test("手前のものが 5xx を返す間は内蔵の画面が出て、終わると同じアドレスで開き直す", async ({
  page,
  site,
}) => {
  // 文書だけが 5xx で、version.json は答える。5 分に一度しか読み込み直さず、ボタンは効く。
  for (const [status, address] of [
    [500, ADDRESS],
    [502, OTHER],
    [530, ADDRESS],
  ] as const) {
    site.documents = (_request, response) => {
      response.writeHead(status, { "content-type": "text/html" }).end("<h1>edge</h1>");
    };
    // oxlint-disable-next-line eslint/no-await-in-loop -- 一つのページで順に開く
    const answer = await page.goto(site.origin + address);
    expect(answer?.status()).toBe(status);
    // oxlint-disable-next-line eslint/no-await-in-loop -- 同上
    await expect(builtIn(page)).toBeVisible();
  }
  await expect(page.getByText("まだつながりません。")).toBeVisible({ timeout: 10_000 });
  await page.waitForTimeout(12_000);
  // 開いた 3 回と、自分で読み込み直した 1 回。
  expect(documents(site)).toHaveLength(4);
  site.documents = undefined;
  await again(page).click();
  await expect(rime(page)).toBeAttached();
  await expect(page).toHaveURL(site.origin + ADDRESS);

  // 何もかも 5xx（トンネルの先が切れたとき）。終わると、触らなくても開く。
  site.edge = 502;
  await page.goto(site.origin + OTHER);
  await expect(builtIn(page)).toBeVisible();
  await page.evaluate(() => {
    sessionStorage.clear();
  });
  await page.waitForTimeout(4000);
  site.edge = undefined;
  await expect(rime(page)).toBeAttached({ timeout: 15_000 });
  await expect(page).toHaveURL(site.origin + OTHER);
});

test("応答が無ければ 20 秒で内蔵の画面を出し、前面に戻るとすぐに開き直す", async ({
  page,
  site,
}) => {
  test.setTimeout(60_000);
  site.documents = () => {};
  const start = Date.now();
  await page.goto(site.origin + ADDRESS, { timeout: 40_000 });
  await expect(builtIn(page)).toBeVisible();
  expect(Date.now() - start).toBeGreaterThan(19_000);
  expect(Date.now() - start).toBeLessThan(30_000);
  expect(documents(site)).toHaveLength(1);
  site.documents = undefined;
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  // 自分の時計（3 秒後）より早い。
  await expect(rime(page)).toBeAttached({ timeout: 2500 });
  await expect(page).toHaveURL(site.origin + ADDRESS);
});

test("HTML だけが届かない間は、一度開き直したら繰り返さない", async ({ page, site }) => {
  test.setTimeout(60_000);
  site.documents = (request) => {
    request.socket.destroy();
  };
  let loads = 0;
  page.on("load", () => (loads += 1));
  await page.goto(site.origin + ADDRESS);
  await expect(builtIn(page)).toBeVisible();
  // 3 秒後の問いに version.json が答え、開き直す。その後の 3 秒後と 10 秒後には何もしない。
  await expect(page.getByText("まだつながりません。")).toBeVisible({ timeout: 10_000 });
  await page.waitForTimeout(16_000);
  expect(loads).toBe(2);
  expect(site.asked.filter(({ path }) => path === VERSION)).toHaveLength(1);
  expect(await page.evaluate(() => Object.keys(sessionStorage))).toEqual(["rime.offline-reload"]);
  // ボタンは、いつでも効く。
  site.documents = undefined;
  await again(page).click();
  await expect(rime(page)).toBeAttached();
});

test("保存が応答しないまま SW が新しくなっても、Rime も内蔵の画面も開く", async ({
  context,
  page,
  site,
}) => {
  await page.goto(site.origin);
  await expect(rime(page)).toBeAttached();
  // 新しい SW では、保存を開く要求がいつまでも終わらない（#231）。
  site.worker = `IDBFactory.prototype.open = () => new EventTarget();\n${site.worker}`;
  await page.evaluate(async () => {
    const { serviceWorker } = navigator;
    const taken = new Promise((done) => {
      serviceWorker.addEventListener("controllerchange", done, { once: true });
    });
    await (await serviceWorker.getRegistration())?.update();
    await taken;
  });
  const start = await context.newPage();
  await start.goto(site.origin + ADDRESS, { timeout: 10_000 });
  await expect(rime(start)).toBeAttached();
  await site.cut();
  await start.goto(site.origin + OTHER, { timeout: 10_000 });
  await expect(builtIn(start)).toBeVisible();
});

test("HTML だけが届かない間、時間による読み込み直しは、およそ 5 分ごとに続く", async ({
  page,
  site,
}) => {
  site.documents = (request) => {
    request.socket.destroy();
  };
  const loads: number[] = [];
  let seconds = 0;
  page.on("load", () => loads.push(seconds));
  await page.clock.install();
  await page.goto(site.origin + ADDRESS);
  // 問い合わせの 10 秒の期限も、この時計で進む。答えが届く前に越えないように、少しずつ進める。
  for (; loads.length < 4 && seconds < 900; seconds += 5) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- 順に進める
    await page.clock.runFor(5000);
    // oxlint-disable-next-line eslint/no-await-in-loop -- 答えが届く間
    await page.waitForTimeout(50);
  }
  const [, first = 0, second = 0, third = 0] = loads;
  expect(first).toBeLessThan(10);
  for (const rest of [second - first, third - second]) {
    expect(rest).toBeGreaterThanOrEqual(295);
    expect(rest).toBeLessThanOrEqual(375);
  }
});

const request = (job: string, deadline = "4102444800") =>
  `/confirm?account=${"a".repeat(64)}&job=${job.repeat(64)}&deadline=${deadline}`;

const send = (page: Page, message: unknown) =>
  page.evaluate((data) => {
    navigator.serviceWorker.controller?.postMessage({ send: data });
  }, message);
const tapped = (page: Page, url: unknown) =>
  send(page, { type: "rime.navigate", url, attempt: "1" });
/** 通知が送る形と、アプリが受け取らないアドレス（`confirmationTarget`）と、SW の書き方と違うアドレス。 */
const GOOD = request("2");
const BAD = [
  `https://example.com${GOOD}`,
  `//example.com${GOOD}`,
  `http://localhost${GOOD}`,
  GOOD.replace("/confirm", "/settings"),
  GOOD.replace("/confirm", "/confirm/"),
  `${GOOD}#approve`,
  `${GOOD}&next=1`,
  `${GOOD}\n`,
  ` ${GOOD}`,
  GOOD.replace("a".repeat(64), "a".repeat(63)),
  GOOD.replace("a".repeat(64), "A".repeat(64)),
  request("2", "0"),
  request("2", "-1"),
  request("2", "9007199254740992"),
  request("2", ""),
  "/confirm",
  "/",
  "javascript:alert(1)",
  [GOOD],
  null,
];

// oxlint-disable-next-line eslint/max-lines-per-function -- 三つの試験が、頼まれたとおりに送る SW を共に使う
test.describe("内蔵の画面の間の通知", () => {
  // ページから頼まれたとおりに SW が送る。押した通知を届ける SW の側は、実サーバーの試験（e2e-i6/unreachable.spec.mjs）が通す。
  test.use({
    before: `self.addEventListener("message", ({ data, source }) => {
  if (data?.send !== undefined) source.postMessage(data.send);
});\n`,
  });
  test("押した通知の依頼へ移る。最後の一つが勝ち、読み込み直しの間隔に待たされない", async ({
    page,
    site,
  }) => {
    test.setTimeout(60_000);
    // HTML だけが届かず、一度開き直した。次は 5 分後になる。
    site.documents = (asked) => {
      asked.socket.destroy();
    };
    await page.goto(site.origin + request("1"));
    await expect(page.getByText("まだつながりません。")).toBeVisible({ timeout: 10_000 });
    await expect.poll(() => page.evaluate(() => sessionStorage.length)).toBe(1);
    await site.cut();
    await tapped(page, request("2"));
    await tapped(page, request("3"));
    await expect(page).toHaveURL(site.origin + request("3"));
    await expect(builtIn(page)).toBeVisible();
    site.documents = undefined;
    await page.waitForTimeout(4000);
    await site.back();
    await expect(rime(page)).toBeAttached({ timeout: 25_000 });
    await expect(page).toHaveURL(site.origin + request("3"));
  });

  test("前の依頼を開き直している途中でも、押した通知の依頼を開く", async ({ page, site }) => {
    await site.cut();
    await page.goto(site.origin + request("1"));
    await expect(builtIn(page)).toBeVisible();
    // 前の依頼の開き直しが始まり、1 秒後に押し、さらに 1.5 秒後に、前の依頼の文書が届く。
    const held: (string | undefined)[] = [];
    const html = await readFile(join(root, "index.html"));
    site.documents = (asked, response) => {
      held.push(asked.url);
      setTimeout(
        () => {
          response.writeHead(200, { "content-type": "text/html" }).end(html);
        },
        asked.url === request("1") ? 2500 : 0,
      );
    };
    await page.evaluate((url) => {
      addEventListener("beforeunload", () => {
        setTimeout(() => {
          const message = { type: "rime.navigate", url, attempt: "1" };
          navigator.serviceWorker.controller?.postMessage({ send: message });
        }, 1000);
      });
    }, request("2"));
    await site.back();
    await expect.poll(() => held[0], { timeout: 15_000 }).toBe(request("1"));
    await expect(rime(page)).toBeAttached({ timeout: 5000 });
    await expect(page).toHaveURL(site.origin + request("2"));
  });

  test("いまの SW からの、確認の画面のアドレスのほかは受け取らない", async ({ page, site }) => {
    // もう一つの SW。このページを動かしていない。
    site.other = site.worker;
    await page.goto(site.origin);
    await page.evaluate(async () => {
      const other = await navigator.serviceWorker.register("/other/worker.js", { type: "module" });
      await new Promise<void>((done) => {
        const { installing } = other;
        installing?.addEventListener("statechange", () => {
          if (installing.state === "activated") done();
        });
      });
    });
    await site.cut();
    await page.goto(site.origin + ADDRESS);
    await expect(builtIn(page)).toBeVisible();
    await page.evaluate(() => {
      let seen = 0;
      navigator.serviceWorker.addEventListener("message", () => {
        document.title = String((seen += 1));
      });
    });
    for (const url of BAD)
      // oxlint-disable-next-line eslint/no-await-in-loop -- 一つずつ順に送る
      await tapped(page, url);
    for (const message of [{ type: "rime.other", url: GOOD }, { url: GOOD }, GOOD, null])
      // oxlint-disable-next-line eslint/no-await-in-loop -- 同上
      await send(page, message);
    const message = { type: "rime.navigate", url: GOOD, attempt: "1" };
    await page.evaluate(async (data) => {
      const { serviceWorker } = navigator;
      // 同じページのスクリプトが作った知らせと、ほかの SW からの知らせ。
      const { controller: source } = serviceWorker;
      serviceWorker.dispatchEvent(new MessageEvent("message", { data, source }));
      window.postMessage(data, "*");
      const other = await serviceWorker.getRegistration("/other/");
      other?.active?.postMessage({ send: data });
    }, message);
    await expect(page).toHaveTitle(String(BAD.length + 6));
    await expect(page).toHaveURL(site.origin + ADDRESS);
    // 正しい形なら、同じ道で届く。
    await tapped(page, GOOD);
    await expect(page).toHaveURL(site.origin + GOOD);
  });
});

for (const [name, before] of [
  [
    "先読みの応答を読めない",
    `Object.defineProperty(FetchEvent.prototype, "preloadResponse", { get() { throw new Error("fault"); } });\n`,
  ],
  [
    "内蔵の画面を作れない",
    `self.Response = new Proxy(Response, { construct(target, args) { if (args[1]?.status === 503) throw new Error("fault"); return new target(...args); } });\n`,
  ],
] as const)
  test.describe(`SW の処理の誤り: ${name}`, () => {
    test.use({ before });
    test("網の応答で開く", async ({ page, site }) => {
      const answer = await page.goto(site.origin + ADDRESS);
      expect(answer?.status()).toBe(200);
      await expect(rime(page)).toBeAttached();
      // 誤りは本当に起きている: 切れば、内蔵の画面ではなくブラウザの誤りになる。
      await site.cut();
      await expect(page.goto(site.origin + OTHER)).rejects.toThrow();
    });
  });

test.describe("SW が計算している間", () => {
  test.use({
    before: `self.addEventListener("message", ({ data, source }) => {
  if (data?.busy === undefined) return;
  for (const end = Date.now() + data.busy; Date.now() < end; );
  source.postMessage("free");
});\n`,
  });
  test("開いているページの要求は、SW を待たない", async ({ page, site }) => {
    await page.goto(site.origin + ADDRESS);
    await expect(rime(page)).toBeAttached();
    const first = await page.evaluate(async (path) => {
      const { serviceWorker } = navigator;
      const free = new Promise((done) => {
        serviceWorker.addEventListener("message", ({ data }) => {
          if (data === "free") done("SW");
        });
      });
      serviceWorker.startMessages();
      serviceWorker.controller?.postMessage({ busy: 4000 });
      await new Promise((done) => {
        setTimeout(done, 300);
      });
      const call = fetch(path, { cache: "no-store" }).then((answer) => answer.text());
      return Promise.race([free, call.then(() => "要求")]);
    }, VERSION);
    expect(first).toBe("要求");
  });
});
