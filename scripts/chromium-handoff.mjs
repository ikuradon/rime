/* oxlint-disable eslint/no-console, eslint/max-lines, eslint/max-lines-per-function, import/max-dependencies -- Manual loopback regression with fixed, sanitized output. */
/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-member-access, typescript/no-unsafe-return, typescript/no-unsafe-argument, typescript/no-unsafe-call -- CDP messages and Node calls in this standalone script. */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";

import { createServer } from "node:net";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    chromium: { type: "string", default: "chromium" },
    "no-sandbox": { type: "boolean", default: false },
    shared: { type: "boolean", default: false },
    scenario: { type: "string", default: "cold" },
  },
});
const scenario = values.scenario;
const shared = Object.is(values.shared, true);
assert.ok(["cold", "restore", "foreground"].includes(scenario));
process.chdir(resolve(import.meta.dirname, ".."));
mkdirSync("target", { recursive: true });
const run = mkdtempSync(resolve("target/chromium-handoff-"));
const sleep = (ms) =>
  new Promise((done) => {
    setTimeout(done, ms);
  });
const procs = [];
const server = resolve(process.env["CARGO_TARGET_DIR"] ?? "target", "debug", "rime-server");
async function reserve() {
  const listener = createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  return listener;
}
const [outer, inner] = await Promise.all([reserve(), reserve()]);
const proxyPort = String(outer.address().port);
const serverPort = String(inner.address().port);
outer.close();
inner.close();
await Promise.all([once(outer, "close"), once(inner, "close")]);
const origin = "http://127.0.0.1:" + proxyPort;
const relay = "ws://127.0.0.1:" + proxyPort + "/relay";
/** @type {string[]} */
const apiCalls = [];
function launch(file, args, options = {}) {
  const child = spawn(file, args, { stdio: ["ignore", "pipe", "pipe"], ...options });
  child.on("error", () => {});
  procs.push(child);
  return child;
}
async function until(name, fn, ms = 15000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Poll loopback readiness.
    const result = await Promise.resolve()
      .then(fn)
      .catch(() => null);
    if (result !== null && result !== undefined && result !== false && result !== "") return result;
    // oxlint-disable-next-line eslint/no-await-in-loop -- Poll loopback readiness.
    await sleep(150);
  }
  throw new Error("Timed out: " + name);
}
class CDP {
  constructor(ws) {
    this.ws = ws;
    this.next = 0;
    this.waits = new Map();
    this.events = [];
    ws.addEventListener("message", ({ data }) => {
      const m = JSON.parse(data);
      if (m.id === undefined) {
        this.events.push(m);
        return;
      }
      const pending = this.waits.get(m.id);
      if (pending === undefined) return;
      const { ok, no, method } = pending;
      if (m.error === undefined) ok(m.result);
      else no(new Error("CDP failed: " + method));
    });
  }
  static async open(url) {
    assert.equal(new URL(url).hostname, "127.0.0.1");
    const ws = new WebSocket(url);
    await new Promise((done, fail) => {
      ws.addEventListener("open", done, { once: true });
      ws.addEventListener("error", fail, { once: true });
      AbortSignal.timeout(5000).addEventListener("abort", fail, { once: true });
    });
    return new CDP(ws);
  }
  async send(method, params = {}) {
    const id = ++this.next;
    const { promise, resolve: ok, reject: no } = Promise.withResolvers();
    this.waits.set(id, { ok, no, method });
    const timer = setTimeout(() => {
      no(new Error("CDP failed: " + method + " timed out"));
    }, 10_000);
    try {
      this.ws.send(JSON.stringify({ id, method, params }));
      return await promise;
    } finally {
      clearTimeout(timer);
      this.waits.delete(id);
    }
  }
  async eval(expression) {
    const value = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (value.exceptionDetails !== undefined) throw new Error("Page evaluation failed");
    return value.result.value;
  }
}
function pageText(cdp, value) {
  return cdp.eval(`document.body?.innerText.includes(${JSON.stringify(value)})`);
}
function click(cdp, text) {
  return cdp.eval(
    `[...document.querySelectorAll("button")].find(b => !b.disabled && b.textContent.trim() === ${JSON.stringify(text)})?.click()`,
  );
}
const connectButton = `[...document.querySelectorAll("main button:enabled")]
  .find(button => button.querySelector("span")?.textContent.trim() === "つなぐ（基本）")`;

function notices(cdp) {
  return cdp.eval(`(async () => {
    const registration = await navigator.serviceWorker.getRegistration("/");
    return (await registration?.getNotifications())?.map(({tag, body, silent, data, navigate}) => ({
      tag, body, silent, url: data?.url, fence: data?.approvalFence, instance: data?.instance, navigate,
    }));
  })()`);
}

/** @returns {{kind: "general" | "closed" | "displayed", tag: string, origin: string}[]} */
function notificationEvents(cdp) {
  return cdp.events
    .filter(({ method }) => method === "BackgroundService.backgroundServiceEventReceived")
    .flatMap(({ params }) => {
      const {
        eventName,
        eventMetadata,
        instanceId,
        origin: eventOrigin,
      } = params.backgroundServiceEvent;
      const identity = { tag: instanceId, origin: eventOrigin };
      if (eventName === "Notification closed") return [{ ...identity, kind: "closed" }];
      if (eventName !== "Notification displayed") return [];
      const general = eventMetadata.some(
        ({ key, value }) =>
          key === "Body" &&
          [
            "要求を受け取りました。開くと状況を確認できます",
            "要求を処理しています。開くと状況を確認できます",
          ].includes(value),
      );
      return [{ ...identity, kind: general === true ? "general" : "displayed" }];
    });
}

function displays(cdp) {
  return notificationEvents(cdp).filter(({ kind }) => kind !== "closed").length;
}

/** @param {string} output */
function approvalAttempts(output) {
  // The diagnostics view prints a registration summary before the allowlisted event rows.
  const [, events] = output.split("\n\n", 2);
  assert.ok(events, "diagnostics contains event rows");
  const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/u.source;
  const pattern = new RegExp(
    [
      /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z /u.source,
      `(${uuid}) ([a-z-]+)`,
      /(?: job=[0-9a-f]{64})?(?: count=\d+)?/u.source,
      `(?: instance=${uuid})?`,
      /(?: source=(?:load|hashchange|pageshow|native|worker|banner|automatic))?/u.source,
      /(?: route=(?:home|connect|other))?/u.source,
      /(?: notice=(?:general|temporary|approval|automatic|update|probe|unknown))?/u.source,
      /(?: result=(?:ok|failed|timeout|origin|path|search|query|open|awaiting_approval|completed|expired_with_response|closed|checking|ready|submitted|accepted|signature_expired))?/u
        .source,
      /(?: http=(?:2xx|3xx|4xx|5xx|unknown))?(?: durationMs=\d+)?(?: controlled=\d+)?(?: uncontrolled=\d+)?$/u
        .source,
    ].join(""),
    "u",
  );
  const rows = events
    .trim()
    .split("\n")
    .map((line) => {
      const match = pattern.exec(line);
      assert.ok(match, "diagnostic event row uses allowed fields");
      return { attempt: match[1], event: match[2] };
    });
  assert.ok(
    rows.some(({ event }) => event === "push-windows"),
    "push window diagnostics exist",
  );
  const groups = Map.groupBy(rows, ({ attempt }) => attempt);
  return [...groups.values()]
    .filter((group) => group.some(({ event }) => event === "push") === true)
    .map((group) =>
      group
        .map(({ event }) => event)
        .filter((event) => !["lease-renew", "push-windows"].includes(event)),
    );
}
function active(cdp) {
  return cdp.events
    .filter(({ method }) => method === "ServiceWorker.workerVersionUpdated")
    .flatMap(({ params }) => params.versions)
    .findLast((version) => version.status === "activated");
}
async function stopSharedWorker(control) {
  const owner = active(control);
  if (owner?.runningStatus === "running")
    await control.send("ServiceWorker.stopWorker", { versionId: owner.versionId });
  await until("first worker stopped", () => active(control)?.runningStatus === "stopped");
}

async function openColdConfirmation(viewing, job, fence) {
  // Read the persisted notification without loading the app. CDP delivers pushes but
  // cannot tap a platform notification, so reproduce the R1c landing in the new tab.
  await viewing.send("Page.navigate", { url: origin + "/healthz" });
  const shown = await until("persisted approval notification", async () =>
    (await notices(viewing))?.find((notice) => notice.fence === fence),
  );
  const target = new URL(shown.url, origin);
  assert.equal(target.origin, origin);
  assert.equal(target.pathname, "/confirm");
  assert.equal(target.searchParams.get("account"), job.account);
  assert.equal(target.searchParams.get("job"), job.job);
  const landing = new URL("/", origin);
  landing.hash = "approve&" + target.searchParams.toString();
  if (shown.navigate !== undefined) assert.equal(shown.navigate, landing.href);
  await viewing.send("Page.navigate", { url: landing.href });
}

try {
  const data = join(run, "data");
  const master = join(run, "master.key");
  writeFileSync(master, randomBytes(32), { mode: 0o600 });
  const env = {
    RIME_MASTER_KEY_FILE: master,
    RIME_DATA_DIR: data,
    RIME_ADDR: "127.0.0.1:" + serverPort,
    RIME_JOB_PROTOCOL: shared ? "shared" : "legacy",
    RIME_PUBLIC_ORIGIN: "https://localhost:8443",
    RIME_RELAY_URL: "wss://localhost:8443/relay",
    RIME_VAPID_PRIVATE_KEY_FILE: join(run, "vapid.key"),
    REGISTRATION: "open",
    RUST_LOG: "warn",
  };
  env.RIME_VAPID_PUBLIC_KEY = execFileSync(server, ["vapid", "generate"], {
    env,
    encoding: "utf8",
  }).trim();
  const backend = launch(server, [], { env });
  backend.stderr.resume();
  const hold = join(run, "hold");
  const proxySource = `
    import { existsSync, unlinkSync } from "node:fs";
    import { serveRimeOrigin } from ${JSON.stringify(pathToFileURL(resolve("packages/crypto-interop/tools/rime-origin.ts")).href)};
    const [holdFile, listen, upstream] = process.argv.slice(1);
    serveRimeOrigin({listen, upstream, root: "apps/web/build"}, {
      hold(method, path) {
        if (method !== "POST" || path !== "/v1/sync/records" || !existsSync(holdFile)) return false;
        unlinkSync(holdFile);
        console.log("held decision append");
        return true;
      },
      response(method, path, status) {
        console.log("req", method, path.replace(/[0-9a-f]{64}/gu, "<hex>"), status);
      },
    });
  `;
  const proxy = launch(process.execPath, [
    "--input-type=module",
    "-e",
    proxySource,
    hold,
    "127.0.0.1:" + proxyPort,
    "127.0.0.1:" + serverPort,
  ]);
  proxy.stderr.resume();
  createInterface({ input: proxy.stdout }).on("line", (line) => {
    apiCalls.push(line);
  });
  await until("local server", async () => (await fetch(origin + "/v1/server")).ok);
  const profile = join(run, "profile");
  mkdirSync(profile);
  const browser = launch(values.chromium, [
    ...(Object.is(values["no-sandbox"], true) ? ["--no-sandbox"] : []),
    "--headless=new",
    "--no-first-run",
    "--disable-gpu",
    "--disable-background-networking",
    "--disable-dev-shm-usage",
    "--remote-debugging-address=127.0.0.1",
    "--remote-debugging-port=0",
    "--user-data-dir=" + profile,
    "about:blank",
  ]);
  browser.stderr.resume();
  const port = await until(
    "Chromium DevToolsActivePort",
    () => readFileSync(join(profile, "DevToolsActivePort"), "utf8").split("\n")[0],
  );
  const endpoint = "http://127.0.0.1:" + String(port);
  const browserCDP = await CDP.open(
    (await (await fetch(endpoint + "/json/version")).json()).webSocketDebuggerUrl,
  );
  const targets = async () => (await fetch(endpoint + "/json/list")).json();
  const blank = (await targets()).find((t) => t.type === "page");
  const control = await CDP.open(blank.webSocketDebuggerUrl);
  await control.send("ServiceWorker.enable");
  if (shared) {
    await control.send("BackgroundService.startObserving", { service: "notifications" });
    await control.send("BackgroundService.setRecording", {
      service: "notifications",
      shouldRecord: true,
    });
  }
  const tab = async () => {
    const { targetId } = await browserCDP.send("Target.createTarget", { url: "about:blank" });
    const target = await until("new Chrome tab", async () =>
      (await targets()).find((t) => t.id === targetId),
    );
    const cdp = await CDP.open(target.webSocketDebuggerUrl);
    await cdp.send("Page.enable");
    if (shared) await cdp.send("Network.enable");
    // Grant notification display, while preventing any real Web Push subscription in the app.
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
      source:
        'if ("PushManager" in globalThis) Object.defineProperty(PushManager.prototype, "subscribe", {value: async () => { throw new Error("CDP only"); }});' +
        'const Native = BroadcastChannel; globalThis.BroadcastChannel = class extends Native { constructor(name) { if (name === "rime-approval") throw new Error("approval channel isolated"); super(name); } };',
    });
    return { cdp, targetId };
  };

  const first = await tab();
  await first.cdp.send("Page.navigate", { url: origin + "/register" });
  await until("registration ready", () =>
    first.cdp.eval('!!document.querySelector("button[type=submit]:enabled")'),
  );
  await click(first.cdp, "登録する");
  await until("account registered", () => pageText(first.cdp, "登録が終わりました。"));
  await first.cdp.send("Page.navigate", { url: origin + "/connect" });
  await until("bunker control", () =>
    first.cdp.eval(
      '[...document.querySelectorAll("button")].some(b => !b.disabled && b.textContent.trim() === "bunker URI を作る")',
    ),
  );
  await click(first.cdp, "bunker URI を作る");
  const bunker = await until("bunker generated", () =>
    first.cdp.eval(
      '[...document.querySelectorAll("textarea")].find(t => t.value.startsWith("bunker://"))?.value',
    ),
  );
  const worker = await until("SW activated", () => active(control));
  console.log("Registration, permission log, and Service Worker initialized");

  const page = !shared || scenario === "cold" ? null : first.cdp;
  if (page === null) await browserCDP.send("Target.closeTarget", { targetId: first.targetId });
  else {
    await page.eval(`document.querySelector('nav a[href="/"]').click()`);
    await until("registered home controlled by SW", () =>
      page.eval(`location.pathname === "/" && !!document.querySelector("#hero-title") &&
        !!navigator.serviceWorker.controller`),
    );
    if (scenario === "restore") {
      await control.send("Page.bringToFront");
      await until("home tab hidden", () => page.eval(`document.visibilityState === "hidden"`));
    }
    // Freeze a background tab only after in-flight startup work has released its locks.
    await until("home startup locks finished", () =>
      page.eval(
        "(async () => { const {held, pending} = await navigator.locks.query(); return held.length === 0 && pending.length === 0; })()",
      ),
    );
    if (scenario === "restore") await page.send("Page.setWebLifecycleState", { state: "frozen" });
  }
  await browserCDP.send("Browser.grantPermissions", { origin, permissions: ["notifications"] });
  // Without the ticket of the URI the relay refuses an app that is not connected yet.
  const { search: ticket } = new URL(new URL(bunker).searchParams.get("relay"));
  const probe = launch(
    process.execPath,
    [
      "packages/crypto-interop/tools/nip46-probe.ts",
      "connect",
      "--state",
      join(run, "client.json"),
      "--relay",
      relay + ticket,
    ],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  const probeDone = once(probe, "exit");
  probe.stdin.on("error", () => {});
  probe.stdin.end(bunker);
  probe.stdout.setEncoding("utf8").on("data", (chunk) => {
    for (const line of String(chunk).split("\n")) {
      const match = line.match(/connected in \d+ ms/u);
      if (match !== null) console.log("NIP-46 probe:", match[0]);
    }
  });
  probe.stderr.setEncoding("utf8").on("data", (chunk) => {
    if (String(chunk).includes("timed out")) console.log("NIP-46 probe timed out");
  });
  const db = new DatabaseSync(join(data, "main.db"), { readOnly: true });
  const row = () =>
    db
      .prepare(
        "SELECT lower(hex(account_id)) AS account, lower(hex(id)) AS job, state, deadline, fence, lease_expires_at, session_applied FROM jobs ORDER BY rowid DESC LIMIT 1",
      )
      .get();
  const entries = () =>
    Number(db.prepare("SELECT count(*) AS count FROM sync_entries").get().count);
  try {
    const job = await until("incoming client job", () => row());
    const before = entries();
    const sendPush = () =>
      control.send("ServiceWorker.deliverPushMessage", {
        origin,
        registrationId: worker.registrationId,
        data: JSON.stringify({
          type: "job",
          account_id: job.account,
          job_id: job.job,
          deadline: job.deadline,
        }),
      });
    await sendPush();
    if (shared) {
      await until("durable approval wait", () => row()?.state === "awaiting_approval");
      await until("first push displayed its approval", () =>
        notificationEvents(control).some(({ kind }) => kind === "displayed"),
      );
      const tag = "rime-job:" + job.account + ":" + job.job;
      // Chromium uses one persistent notification slot per origin and tag. CDP does
      // not always log a close for a same-tag replacement after the 1.5 s budget.
      const initial = notificationEvents(control);
      assert.ok(
        initial.every((entry) => new URL(entry.origin).origin === origin && entry.tag === tag),
        "the initial push used only the current job's notification slot",
      );
      const sequence = initial.map(({ kind }) => kind);
      assert.deepEqual(
        sequence,
        sequence[0] === "general"
          ? ["general", ...(sequence.includes("closed") ? ["closed"] : []), "displayed"]
          : ["displayed"],
        "the initial push showed an approval, optionally after a generic notice",
      );
      const initialDisplays = displays(control);
      const deferred = row();
      assert.equal(deferred.fence, 1);
      assert.equal(deferred.lease_expires_at, null);
      assert.equal(entries(), before + 1);
      let viewing = page;
      if (scenario === "cold") {
        await stopSharedWorker(control);
        const reopened = await tab();
        viewing = reopened.cdp;
        await openColdConfirmation(viewing, job, deferred.fence);
      } else if (scenario === "restore") {
        await page.send("Page.setWebLifecycleState", { state: "active" });
        assert.equal(await page.eval("location.pathname"), "/");
        await page.send("Page.bringToFront");
        await until("home tab returned to foreground", () =>
          page.eval(`document.visibilityState === "visible"`),
        );
      }
      try {
        await until("connect button enabled", () =>
          viewing.eval(`location.pathname === "/confirm" && Boolean(${connectButton})`),
        );
      } catch (error) {
        const state = await viewing.eval(
          "({ route: location.pathname, visible: document.visibilityState, controller: Boolean(navigator.serviceWorker?.controller) })",
        );
        console.log(
          "Confirmation page state:",
          JSON.stringify(state),
          "HTTP statuses:",
          JSON.stringify(apiCalls.slice(-20)),
        );
        throw error;
      }
      assert.equal(await viewing.eval("location.hash"), "");
      assert.equal(await viewing.eval('new URLSearchParams(location.search).get("job")'), job.job);
      if (scenario === "cold") {
        assert.ok(
          !viewing.events.some(
            ({ method, params }) =>
              method === "Network.requestWillBeSent" &&
              params.type === "Document" &&
              new URL(params.request.url).pathname === "/confirm",
          ),
        );
      }
      const initialNotices = await notices(viewing);
      assert.equal(initialNotices.length, 1, "only the approval remains after the initial push");
      assert.ok(
        initialNotices[0].tag === tag && initialNotices[0].fence === deferred.fence,
        "the remaining notification is the current approval",
      );
      if (scenario === "foreground") {
        const original = initialNotices[0];
        await sendPush();
        await until("quiet notification for the visible confirmation", async () =>
          (await notices(viewing))?.some(
            ({ tag: noticeTag, body, silent, url, fence }) =>
              noticeTag === "rime-update" &&
              body === "確認が必要な要求があります。開いて内容を確かめてください" &&
              silent === true &&
              url?.startsWith("/confirm?") === true &&
              fence === undefined,
          ),
        );
        assert.deepEqual(
          (await notices(viewing)).filter((notice) => notice.tag === tag),
          [original],
        );
        // BackgroundService and Runtime reports arrive over separate DevTools sockets.
        await until(
          "redelivery displayed a notification",
          () => displays(control) > initialDisplays,
        );
        assert.equal(
          displays(control),
          initialDisplays + 1,
          "redelivery displayed one notification",
        );
        assert.equal(entries(), before + 1);
        console.log("Redelivery kept the approval and displayed one silent temporary notification");
      }
      assert.equal(row().state, "awaiting_approval");
      assert.equal(row().fence, 1);
      const t = performance.now();
      assert.equal(
        await viewing.eval(`(() => {
          const button = ${connectButton};
          if (!button) return false;
          button.click();
          return true;
        })()`),
        true,
      );
      await until(
        "completed confirmation",
        () =>
          viewing.eval(
            `document.querySelector('main p[role="status"].success')?.textContent.trim() === "承認しました"`,
          ),
        18_000,
      );
      assert.equal((await Promise.race([probeDone, sleep(15000).then(() => [-1])]))[0], 0);
      assert.equal(row().state, "completed");
      assert.equal(row().session_applied, 1);
      assert.equal(row().fence, 2);
      // One pending approval, choice, connect decision, response history and finalization.
      // Connect stores its template in the decision and needs no separate approval_once record.
      await until("connect finalization saved", () => entries() === before + 5);
      assert.equal(
        displays(control),
        initialDisplays + (scenario === "foreground" ? 1 : 0),
        "notification count",
      );
      assert.equal(
        apiCalls.filter((line) => line === "req POST /v1/jobs/<hex>/complete 200").length,
        1,
      );
      assert.equal(
        apiCalls.filter((line) => line.startsWith("req POST /v1/jobs/<hex>/release ")).length,
        0,
      );
      assert.equal(
        viewing.events.filter(
          ({ method, params }) =>
            method === "Network.requestWillBeSent" &&
            params.request.method === "POST" &&
            new URL(params.request.url).pathname.startsWith("/v1/jobs/"),
        ).length,
        0,
      );
      const duration = Math.round(performance.now() - t);
      console.log(
        scenario +
          ": first form, response at " +
          duration +
          " ms, fence " +
          String(row().fence) +
          ", one decision and one complete",
      );
    } else {
      await until("first claim", () => row()?.state === "leased");
      console.log("Synthetic push woke SW without a WebApp tab; real server accepted claim");
      const beforeColdBoot = apiCalls.filter(
        (line) => line === "req POST /v1/sync/records 200",
      ).length;
      const reopened = await tab();
      const confirm = new URL("/confirm", origin);
      confirm.search = new URLSearchParams({
        account: job.account,
        job: job.job,
        deadline: String(job.deadline),
      });
      await reopened.cdp.send("Page.navigate", { url: confirm.href });
      await until("cold approval form", () =>
        pageText(reopened.cdp, "クライアントが接続を求めています"),
      );
      console.log(
        "Cold /confirm rendered the initial form with the page's approval BroadcastChannel disabled",
      );
      await until(
        "startup membership probe finished",
        () =>
          apiCalls.filter((line) => line === "req POST /v1/sync/records 200").length >
          beforeColdBoot,
      );
      writeFileSync(hold, "");
      await click(reopened.cdp, "承認する");
      await until("decision accepted before record", () =>
        pageText(reopened.cdp, "受け付けました"),
      );
      await until("first decision append withheld", () =>
        apiCalls.includes("held decision append"),
      );
      assert.equal(entries(), before);
      console.log(
        "The first decision was accepted by the SW while its append was held before the server",
      );
      const stoppable = await until("worker running", () => {
        const latest = active(control);
        return latest?.runningStatus === "running" ? latest : null;
      });
      await control.send("ServiceWorker.stopWorker", { versionId: stoppable.versionId });
      await until("worker actually stopped", () => active(control)?.runningStatus === "stopped");
      await until(
        "original lease expired",
        () => Math.floor(Date.now() / 1000) > row().lease_expires_at,
        35000,
      );
      await sendPush();
      await until("second claim", () => row().fence === 2 && row().state === "leased");
      await until("new form on the same page", () =>
        pageText(reopened.cdp, "端末が確認をやり直しました"),
      );
      console.log(
        "CDP stopped the active SW; redelivery produced a different form on the same page",
      );
      await click(reopened.cdp, "承認する");
      await until("confirmed complete", () =>
        pageText(reopened.cdp, "完了しました。クライアントに応答しました。"),
      );
      const [code] = await Promise.race([probeDone, sleep(15000).then(() => [-1])]);
      assert.equal(code, 0);
      assert.equal(row().state, "completed");
      assert.equal(row().session_applied, 1);
      assert.equal(db.prepare("SELECT count(*) AS count FROM push_subscriptions").get().count, 0);
      await until("final policy confirmation saved", () => entries() === before + 2);
      assert.equal(
        apiCalls.filter((line) => line === "req POST /v1/jobs/<hex>/complete 200").length,
        1,
      );
      console.log("Server stored a single decision and its finalization; one successful /complete");
      const bootPosts = apiCalls.filter((line) => line === "req POST /v1/sync/records 200").length;
      await reopened.cdp.send("Page.navigate", { url: origin + "/diagnostics" });
      await until("diagnostics view", () => pageText(reopened.cdp, "decided"));
      const events = await reopened.cdp.eval('document.querySelector("main pre").innerText');
      const names = approvalAttempts(events);
      assert.deepEqual(names, [
        ["push", "claim", "ask", "pending", "decide"],
        ["push", "claim", "ask", "pending", "decide", "decided"],
      ]);
      console.log("Diagnostics showed both attempts:", JSON.stringify(names));
      await until(
        "diagnostics startup probe",
        () =>
          apiCalls.filter((line) => line === "req POST /v1/sync/records 200").length > bootPosts,
      );
      await sleep(400);
      const startIdle = apiCalls.length;
      await until(
        "unchanged foreground caught up",
        () =>
          apiCalls
            .slice(startIdle)
            .some((line) => line.startsWith("req GET /v1/sync/records/after/")),
        34000,
      );
      const idle = apiCalls.slice(startIdle);
      assert.ok(idle.includes("req GET /v1/devices 200"));
      assert.ok(!idle.some((line) => line.startsWith("req POST /v1/sync/records ")));
      console.log("Thirty-second foreground refresh fetched devices and the log with no sync POST");
    }
  } finally {
    db.close();
  }
  control.ws.close();
  browserCDP.ws.close();
} catch (error) {
  // Browser protocol and subprocess errors may contain data from the private fixture.
  console.error(
    (error instanceof Error && /^(?:Timed out:|CDP failed:)/u.test(error.message)) ||
      (error instanceof assert.AssertionError && Object.is(error.generatedMessage, false))
      ? error.message
      : "Local Chromium handoff check failed. Verify the build and Chromium executable.",
  );
  process.exitCode = 1;
} finally {
  for (const proc of procs.toReversed()) {
    if (proc.exitCode === null && proc.signalCode === null && proc.pid !== undefined) {
      const stopped = once(proc, "exit");
      proc.kill();
      // oxlint-disable-next-line eslint/no-await-in-loop -- Stop children before removing their fixture.
      await Promise.race([stopped, sleep(2000)]);
      if (proc.exitCode === null && proc.signalCode === null) {
        proc.kill("SIGKILL");
        // oxlint-disable-next-line eslint/no-await-in-loop -- Ensure the process has stopped.
        await stopped;
      }
    }
  }
  rmSync(run, { recursive: true, force: true });
}
process.exit(process.exitCode ?? 0);
