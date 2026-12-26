/* oxlint-disable eslint/max-lines, eslint/max-lines-per-function -- どの試験も、応答を差し替えられる自分のサーバーを同じ仕掛けで持ち、一つの流れを順に書く */
// t578（docs/architecture.md 5.2 の「起動のファイルが届かないとき」）: ビルドした HTML そのものが、起動の失敗にどう応えるか。
// CI は Chromium だけ。ほかのブラウザでも同じ試験を手元で動かせるように、CDP は使わない。`RIME_START_BUILD` で、別のビルドを試せる。
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { expect, test as base, type Page } from "@playwright/test";
import { serveRimeOrigin } from "../../../packages/crypto-interop/tools/rime-origin.ts";

const root = resolve(process.env["RIME_START_BUILD"] ?? "../../target/ui-harness/build");
const html = await readFile(join(root, "index.html"), "utf8");
const starts = [...html.matchAll(/href="([^"]+)" rel="modulepreload"/gu)].map(
  ([, file = ""]) => file,
);
const named = (part: string) => starts.find((file) => file.includes(part)) ?? "";
const ADDRESS = "/confirm?x=3#job=abc";

type Answer = (response: ServerResponse) => void;
interface Site {
  origin: string;
  asked: { path: string; document: boolean }[];
  /** 製品のファイルの代わりの応答。 */
  instead: Map<string, Answer>;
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

const test = base.extend<{ site: Site }>({
  // oxlint-disable-next-line eslint/no-empty-pattern -- Playwright は、使わない仕掛けも分割の形で受ける
  site: async ({}, use) => {
    const port = await freePort();
    const server = serveRimeOrigin({ listen: `127.0.0.1:${port}`, upstream: "127.0.0.1:9", root });
    const files = server.listeners("request")[0];
    const site: Site = { origin: `http://localhost:${port}`, asked: [], instead: new Map() };
    server.removeAllListeners("request");
    server.on("request", (request: IncomingMessage, response: ServerResponse) => {
      const path = request.url ?? "";
      site.asked.push({ path, document: request.headers["sec-fetch-mode"] === "navigate" });
      const instead = site.instead.get(path);
      if (instead === undefined) files?.call(server, request, response);
      else instead(response);
    });
    await once(server, "listening");
    await use(site);
    server.close();
    server.closeAllConnections();
  },
});

/** Rime が描いたもの。見張りの箱は、この外に出る。 */
const rime = (page: Page) => page.locator(".app-root > :not(script)").first();
const box = (page: Page) => page.locator("body > main");
const documents = (site: Site) => site.asked.filter(({ document }) => document).length;

test("CSP は、二つのスクリプトをハッシュで許すほかは、元のまま", () => {
  const policy = /http-equiv="content-security-policy" content="([^"]*)"/u.exec(html)?.[1] ?? "";
  const hashes = [...html.matchAll(/<script>([\s\S]*?)<\/script>/gu)].map(
    ([, script = ""]) => `'sha256-${createHash("sha256").update(script).digest("base64")}'`,
  );
  expect(hashes).toHaveLength(2);
  const rules = new Map(policy.split("; ").map((rule) => [rule.split(" ")[0], rule]));
  expect(rules.get("script-src")?.split(" ").toSorted()).toEqual(
    ["script-src", "'self'", "'wasm-unsafe-eval'", ...hashes].toSorted(),
  );
  expect(rules.get("default-src")).toBe("default-src 'none'");
  expect(rules.get("connect-src")).toBe("connect-src 'self'");
  expect(policy).not.toContain("unsafe-inline");
});

test("ふつうの起動では、何も出さず、何も尋ねず、始まった後は何が起きても読み込み直さない", async ({
  page,
  site,
}) => {
  await page.clock.install();
  await page.goto(site.origin + ADDRESS);
  await expect(rime(page)).toBeAttached();
  await page.clock.fastForward(21_000);
  await page.evaluate(() => {
    void Promise.reject(new Error("Importing a module script failed."));
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await page.waitForTimeout(1000);
  await page.clock.fastForward(301_000);
  await page.waitForTimeout(1000);
  await expect(box(page)).toHaveCount(0);
  for (const file of starts) expect(site.asked.filter(({ path }) => path === file)).toHaveLength(1);
  expect(site.asked.filter(({ path }) => path === "/")).toHaveLength(0);
  expect(documents(site)).toBe(1);
  expect(await page.evaluate(() => sessionStorage.getItem("rime.offline-reload"))).toBeNull();
});

const answer = (status: number, type: string, body: string | Buffer): Answer => {
  return (response) => {
    response.writeHead(status, { "content-type": type }).end(body);
  };
};
const cut: Answer = (response) => {
  response.destroy();
};

for (const [name, file, broken] of [
  ["502", named("/entry/start."), answer(502, "text/html", "edge")],
  ["切断", named("/nodes/0."), cut],
  ["HTML", named("/chunks/"), answer(200, "text/html", "login")],
] as const)
  test(`起動のファイルが届かない（${name}）: そう言い、届くと同じアドレスで開き直す`, async ({
    page,
    site,
  }) => {
    site.instead.set(file, broken);
    await page.clock.install();
    await page.goto(site.origin + ADDRESS);
    await expect(box(page).getByRole("heading")).toHaveText("Rime につながりません");
    // ボタンも、先に尋ねる。
    await box(page).getByRole("button", { name: "もう一度読み込む" }).click();
    await expect(box(page).getByText("画面のファイルがまだ届きません。")).toBeVisible();
    expect(documents(site)).toBe(1);
    expect(await page.evaluate(() => sessionStorage.length)).toBe(0);
    site.instead.clear();
    // 次に確かめるのは、長くて 60 秒後。
    await page.clock.fastForward(61_000);
    await expect(rime(page)).toBeAttached();
    await expect(page).toHaveURL(site.origin + ADDRESS);
    await expect(box(page)).toHaveCount(0);
    expect(documents(site)).toBe(2);
  });

test("ファイルは全部届くのに起動が失敗する: 一度だけ読み込み直し、つながらないとは言わない", async ({
  page,
  site,
}) => {
  site.instead.set(
    named("/entry/app."),
    answer(200, "text/javascript", 'throw new Error("detail of the fault")'),
  );
  await page.goto(site.origin + ADDRESS);
  await expect(box(page).getByText("Rime の中で問題が起きました。")).toBeVisible();
  await page.waitForTimeout(16_000);
  expect(documents(site)).toBe(2);
  await expect(box(page)).not.toContainText(/detail|job|confirm/u);
  expect(await page.evaluate(() => Object.keys(sessionStorage))).toEqual(["rime.offline-reload"]);
});

test("遅い回線: 20 秒でそう言うだけで、続いている読み込みを切らない", async ({ page, site }) => {
  const file = named("/entry/app.");
  const body = await readFile(join(root, file));
  const held: ServerResponse[] = [];
  site.instead.set(file, (response) => void held.push(response));
  await page.clock.install();
  await page.goto(site.origin + ADDRESS, { waitUntil: "commit" });
  await expect.poll(() => site.asked.some(({ path }) => path === file)).toBe(true);
  // 見張りは CSS の後に動く。その時計が始まってから進める。
  await expect(page.locator(".app-root")).toBeAttached();
  const asked = site.asked.length;
  await page.clock.fastForward(21_000);
  await expect(box(page).getByRole("heading")).toHaveText("Rime を読み込んでいます");
  await page.clock.fastForward(301_000);
  await page.waitForTimeout(1000);
  expect(site.asked.slice(asked).filter(({ path }) => path === "/" || path === file)).toEqual([]);
  // ボタンが確かめている間に Rime が始まったら、確かめ終わっても読み込み直さない。
  const pages: ServerResponse[] = [];
  site.instead.set("/", (response) => void pages.push(response));
  await box(page).getByRole("button", { name: "もう一度読み込む" }).click();
  await expect.poll(() => pages.length).toBe(1);
  site.instead.delete(file);
  for (const response of held) answer(200, "text/javascript", body)(response);
  await expect(rime(page)).toBeAttached();
  await expect(box(page)).toHaveCount(0);
  for (const response of pages) answer(200, "text/html", html)(response);
  await page.waitForTimeout(1500);
  expect(documents(site)).toBe(1);
});

test("一つのファイルの最初の要求だけに応答が無いとき、ボタンで開き直せる", async ({
  page,
  site,
}) => {
  // 確かめる最初の要求は、応答の無い要求の後ろで 20 秒待ってあきらめる。そこから取り直す。
  test.setTimeout(60_000);
  const file = named("/entry/app.");
  site.instead.set(file, () => void site.instead.delete(file));
  await page.clock.install();
  await page.goto(site.origin + ADDRESS, { waitUntil: "commit" });
  await expect.poll(() => site.instead.size).toBe(0);
  await expect(page.locator(".app-root")).toBeAttached();
  await page.clock.fastForward(21_000);
  await box(page).getByRole("button", { name: "もう一度読み込む" }).click();
  await expect(rime(page)).toBeAttached({ timeout: 35_000 });
  await expect(page).toHaveURL(site.origin + ADDRESS);
  await expect(box(page)).toHaveCount(0);
  expect(documents(site)).toBe(2);
});

for (const by of ["時計", "ボタン"])
  test(`型の大文字と小文字は問わない: Text/JavaScript で届いたファイルでも、${by}で開き直す`, async ({
    page,
    site,
  }) => {
    const file = named("/entry/app.");
    site.instead.set(file, answer(502, "text/html", "edge"));
    await page.clock.install();
    await page.goto(site.origin + ADDRESS);
    await expect(box(page).getByRole("heading")).toHaveText("Rime につながりません");
    site.instead.set(file, answer(200, "Text/JavaScript", await readFile(join(root, file))));
    site.instead.set("/", answer(200, "Text/HTML; charset=utf-8", html));
    if (by === "時計") await page.clock.fastForward(61_000);
    else await box(page).getByRole("button", { name: "もう一度読み込む" }).click();
    await expect(rime(page)).toBeAttached();
    await expect(page).toHaveURL(site.origin + ADDRESS);
    expect(documents(site)).toBe(2);
  });

const request = (job: string) =>
  `/confirm?account=${"a".repeat(64)}&job=${job.repeat(64)}&deadline=4102444800`;

/** `tap`: 通知を押したとき、SW の本物の処理が動く。`send`: SW がそのまま送る。 */
const worker = `self.addEventListener("message", ({ data, source }) => {
  if (data?.send !== undefined) source.postMessage(data.send);
  if (data?.tap === undefined) return;
  const event = new ExtendableEvent("notificationclick");
  Object.defineProperties(event, {
    notification: { value: { data: { url: data.tap }, close() {} } },
    waitUntil: { value() {} },
  });
  self.dispatchEvent(event);
});\n${await readFile(join(root, "service-worker.js"), "utf8")}`;
const ask = (page: Page, message: object) =>
  page.evaluate((data) => {
    navigator.serviceWorker.controller?.postMessage(data);
  }, message);

test.describe("起動に失敗した画面の間の通知", () => {
  const file = named("/entry/app.");
  test.beforeEach(async ({ page, site }) => {
    for (const path of ["/service-worker.js", "/other/worker.js"])
      site.instead.set(path, answer(200, "text/javascript", worker));
    // 起動のファイルが手元に残らないように、Rime ではないページから SW を入れる。
    site.instead.set("/blank", answer(200, "text/html", "<title>blank</title>"));
    await page.goto(`${site.origin}/blank`);
    await page.evaluate(() =>
      navigator.serviceWorker.register("/service-worker.js", { type: "module" }),
    );
    await expect
      .poll(() => page.evaluate(() => navigator.serviceWorker.controller?.state))
      .toBe("activated");
    await page.goto("about:blank");
    site.asked.length = 0;
    site.instead.set(file, answer(502, "text/html", "edge"));
    await page.clock.install();
  });

  for (const [from, by] of [
    [request("1"), "押したとき"],
    [request("1"), "時計"],
    [request("1"), "ボタン"],
    ["/", "時計"],
    ["/", "ボタン"],
  ] as const)
    test(`押した依頼を開く（${from === "/" ? "ホーム" : "前の依頼"}から、${by}）`, async ({
      page,
      site,
    }) => {
      await page.goto(site.origin + from);
      await expect(box(page).getByRole("heading")).toHaveText("Rime につながりません");
      // 自分で読み込み直したばかりでも、押した依頼は 5 分待たせない。
      await page.evaluate(() => {
        sessionStorage.setItem("rime.offline-reload", String(Date.now()));
      });
      if (by === "押したとき") {
        // 時計が次に確かめるのは、二度目の確かめの 10 秒後。
        await page.clock.fastForward(4000);
        const checks = () => site.asked.filter(({ path }) => path === "/").length;
        await expect.poll(checks).toBe(2);
        await page.waitForTimeout(300);
        site.instead.delete(file);
        await ask(page, { tap: request("2") });
      } else {
        await ask(page, { tap: request("3") });
        await expect(page).toHaveURL(site.origin + request("3"));
        await ask(page, { tap: request("2") });
        await expect(page).toHaveURL(site.origin + request("2"));
        // 押した通知の確かめが終わるまで、ボタンは効かない。終わってからファイルを戻す。
        const button = box(page).getByRole("button", { name: "もう一度読み込む" });
        await expect(async () => {
          await button.click();
          const note = box(page).getByText("画面のファイルがまだ届きません。");
          await expect(note).toBeVisible({ timeout: 500 });
        }).toPass();
        expect(documents(site)).toBe(1);
        site.instead.delete(file);
        if (by === "時計") await page.clock.fastForward(61_000);
        else await button.click();
      }
      await expect(rime(page)).toBeAttached();
      await expect(page).toHaveURL(site.origin + request("2"));
      expect(site.asked.filter(({ document }) => document).map(({ path }) => path)).toEqual([
        from,
        request("2"),
      ]);
    });

  test("画面が出る前と、開き直している途中に押した依頼も開く", async ({ page, site }) => {
    const held: ServerResponse[] = [];
    site.instead.set(file, (response) => void held.push(response));
    await page.goto(site.origin + request("1"), { waitUntil: "commit" });
    await expect.poll(() => held.length).toBe(1);
    await expect(page.locator(".app-root")).toBeAttached();
    await page.evaluate(() => {
      navigator.serviceWorker.addEventListener(
        "message",
        ({ data }: MessageEvent<{ type?: string }>) => {
          if (data.type === "rime.navigate") document.title = "届いた";
        },
      );
    });
    await ask(page, { tap: request("2") });
    await expect(page).toHaveTitle("届いた");
    await expect(page).toHaveURL(site.origin + request("1"));
    site.instead.set(file, answer(502, "text/html", "edge"));
    for (const response of held) answer(502, "text/html", "edge")(response);
    await expect(page).toHaveURL(site.origin + request("2"));
    await expect(box(page).getByRole("heading")).toHaveText("Rime につながりません");
    // 開き直しが始まってから押す。始まった読み込みは、前の依頼のままで、応答が無い。もう尋ねずに、開き直す。
    site.instead.set(request("2"), () => {});
    await page.evaluate((tap) => {
      addEventListener("beforeunload", () => {
        navigator.serviceWorker.controller?.postMessage({ tap });
      });
    }, request("3"));
    site.instead.delete(file);
    const asked = site.asked.length;
    await page.clock.fastForward(61_000);
    await expect(rime(page)).toBeAttached();
    await expect(page).toHaveURL(site.origin + request("3"));
    expect(site.asked.slice(asked).filter(({ path }) => path === "/")).toHaveLength(1);
  });

  test("遅いだけのときは、続いている読み込みを切らずに、押した依頼で始まる", async ({
    page,
    site,
  }) => {
    const held: ServerResponse[] = [];
    site.instead.set(file, (response) => void held.push(response));
    await page.goto(site.origin + request("1"), { waitUntil: "commit" });
    await expect.poll(() => held.length).toBe(1);
    await expect(page.locator(".app-root")).toBeAttached();
    await page.clock.fastForward(21_000);
    await expect(box(page).getByRole("heading")).toHaveText("Rime を読み込んでいます");
    const asked = site.asked.length;
    await ask(page, { tap: request("2") });
    await expect(page).toHaveURL(site.origin + request("2"));
    await page.waitForTimeout(500);
    expect(site.asked.slice(asked).filter(({ path }) => path === "/" || path === file)).toEqual([]);
    const body = await readFile(join(root, file));
    for (const response of held) answer(200, "text/javascript", body)(response);
    await expect(rime(page)).toBeAttached();
    await expect(page).toHaveURL(site.origin + request("2"));
    expect(documents(site)).toBe(1);
  });

  test("いまの SW からの、確認の画面のアドレスのほかは受け取らない", async ({ page, site }) => {
    await page.goto(site.origin + ADDRESS);
    await expect(box(page).getByRole("heading")).toHaveText("Rime につながりません");
    await page.evaluate(async () => {
      let seen = 0;
      navigator.serviceWorker.addEventListener("message", () => {
        document.title = String((seen += 1));
      });
      const other = await navigator.serviceWorker.register("/other/worker.js", { type: "module" });
      const { installing } = other;
      await new Promise<void>((done) => {
        installing?.addEventListener("statechange", () => {
          if (installing.state === "activated") done();
        });
      });
    });
    const url = request("2");
    const type = "rime.navigate";
    const wrong = [
      ...[
        `https://example.com${url}`,
        `//example.com${url}`,
        `${site.origin}${url}`,
        url.replace("/confirm", "/settings"),
        `${url}#approve`,
        `${url}&next=1`,
        `${url}\n`,
        url.replace("a".repeat(64), "A".repeat(64)),
        url.replace("4102444800", "0"),
        url.replace("4102444800", "9007199254740992"),
        "/clients",
        "/",
        "javascript:alert(1)",
        [url],
        null,
      ].map((bad) => ({ type, url: bad })),
      { type: "rime.other", url },
      { url },
      url,
      null,
    ];
    for (const send of wrong)
      // oxlint-disable-next-line eslint/no-await-in-loop -- 一つずつ順に送る
      await ask(page, { send });
    // 同じページのスクリプトが作った知らせと、ほかの SW からの知らせ。
    await page.evaluate(
      async (data) => {
        const { serviceWorker } = navigator;
        const { controller: source } = serviceWorker;
        serviceWorker.dispatchEvent(new MessageEvent("message", { data, source }));
        window.postMessage(data, "*");
        const other = await serviceWorker.getRegistration("/other/");
        other?.active?.postMessage({ send: data });
      },
      { type, url },
    );
    await expect(page).toHaveTitle(String(wrong.length + 2));
    await expect(page).toHaveURL(site.origin + ADDRESS);
    // 正しい形なら、同じ道で届く。
    await ask(page, { send: { type, url } });
    await expect(page).toHaveURL(site.origin + url);
  });
});
