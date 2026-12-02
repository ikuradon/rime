// Run against a VITE_RIME_JOB_PROTOCOL=2 static build with Node 26 and Chromium.
/* oxlint-disable eslint/max-lines -- Each failure mode shares the same browser and SW fixture. */
/* oxlint-disable typescript/no-unsafe-argument, typescript/no-unsafe-assignment, typescript/no-unsafe-call, typescript/no-unsafe-member-access, typescript/no-unsafe-return, typescript/strict-boolean-expressions, typescript/restrict-plus-operands -- The web workspace has no Node or DevTools Protocol types. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { join, resolve as resolvePath, extname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { build } from "vite";

const given = resolvePath(process.argv[2] ?? "apps/web/build");
const mode = process.argv[3];
const allHintsFail = mode === "--all-hints-fail";
const concurrentTaps = mode === "--concurrent-taps";
const moveDuringRequery = mode === "--move-during-requery";
const anchorLanding = mode === "--anchor-landing";
const pushNotices = mode === "--push-notices";
const pushApprovalNotices = mode === "--push-approval-notices";
// R1d-2 body: the fixture worker built with RIME_PUSH_DELIVERY_DROP drops the approval hints inside a push.
const pushDropLanding = mode === "--push-drop-landing";
const pushDropDelivery = mode === "--push-drop-delivery" || pushDropLanding;
const probeF2 = mode === "--probe-f2";
const workerRun = mode === "--worker-run";
const focusOnly = mode === "--focus-only" || concurrentTaps || moveDuringRequery;
const routeTimeout = mode === "--route-timeout" || mode === "--broadcast-only" || allHintsFail;
const directFails = mode === "--broadcast-only" || allHintsFail || focusOnly;
const types = {
  ".js": "text/javascript",
  ".html": "text/html",
  ".json": "application/json",
  ".wasm": "application/wasm",
  ".css": "text/css",
  ".webmanifest": "application/manifest+json",
};
const here = (path) => fileURLToPath(new URL(path, import.meta.url));
async function buildApprovalWorker() {
  const bundle = await build({
    configFile: false,
    root: here("../"),
    define: {
      "import.meta.env.VITE_RIME_JOB_PROTOCOL": '"2"',
      RIME_WEB_ORIGIN: '"https://rime.example"',
      RIME_KIT_ORIGIN: '"https://kit.example"',
      RIME_OBS_BUILD: "false",
      RIME_OBS_DSN: "undefined",
      RIME_NOTIFICATION_PROBE: "false",
      RIME_PUSH_DELIVERY_DROP: String(pushDropDelivery),
    },
    plugins: [
      {
        name: "test-approval-session",
        enforce: "pre",
        resolveId(source) {
          if (source.endsWith("/shared-session.ts")) return here("./test-confirmation-session.ts");
          return null;
        },
      },
    ],
    build: {
      write: false,
      lib: { entry: here("../src/service-worker/index.ts"), formats: ["es"] },
      rolldownOptions: { output: { codeSplitting: false } },
    },
  });
  const result = Array.isArray(bundle) ? bundle[0] : bundle;
  const entry = result.output.find((output) => output.type === "chunk" && output.isEntry);
  assert.ok(entry, "compiled notification worker fixture");
  assert.ok(
    entry.code.includes("a waiting approval cannot write to the server"),
    "fixture session is linked",
  );
  assert.equal(
    entry.code.includes("rime-test:push-delivery-drop"),
    pushDropDelivery,
    "the push delivery drop is linked only when asked",
  );
  assert.equal(
    entry.code.includes("pushSignal"),
    pushDropDelivery,
    "the worker's push signal hook is compiled in only when asked",
  );
  return entry.code;
}

function holdLandingGoto(source) {
  const call = /[\w$]+\([\w$]+,\{replace:!0\}\)(?=\.catch)/gu;
  assert.equal([...source.matchAll(call)].length, 1, "compiled landing goto call");
  return source.replaceAll(call, "(globalThis.rimeTestLanding?.(()=>$&)??$&)");
}

// R1d-2 body (--push-drop-landing): the product API 2 app with only its account boot replaced
// (`test-confirmation-page.ts`, the worker fixture's account and device). Built next to the given build.
async function buildLandingPage(out) {
  const { createBuilder } = await import("vite-plus");
  const saved = {
    dir: process.env.RIME_WEB_BUILD_DIR,
    protocol: process.env.VITE_RIME_JOB_PROTOCOL,
    cwd: process.cwd(),
  };
  const from = 'import { boot, type Account, type Boot } from "./account-flow.ts";';
  let swapped = 0;
  process.env.RIME_WEB_BUILD_DIR = out;
  process.env.VITE_RIME_JOB_PROTOCOL = "2";
  process.chdir(here("../"));
  try {
    // Like `vp build`: the client, the server and the adapter (static pages) together.
    const builder = await createBuilder({
      configFile: here("../vite.config.ts"),
      root: here("../"),
      logLevel: "warn",
      plugins: [
        {
          name: "test-landing-boot",
          enforce: "pre",
          transform(code, id) {
            if (!id.endsWith("/src/lib/ui/app.svelte.ts")) return null;
            assert.ok(code.includes(from), "app.svelte.ts imports boot");
            swapped += 1;
            return code.replace(
              from,
              `import { type Account, type Boot } from "./account-flow.ts";\nimport { boot } from ${JSON.stringify(here("./test-confirmation-page.ts"))};`,
            );
          },
        },
      ],
    });
    await builder.buildApp();
  } finally {
    if (saved.dir === undefined) delete process.env.RIME_WEB_BUILD_DIR;
    else process.env.RIME_WEB_BUILD_DIR = saved.dir;
    if (saved.protocol === undefined) delete process.env.VITE_RIME_JOB_PROTOCOL;
    else process.env.VITE_RIME_JOB_PROTOCOL = saved.protocol;
    process.chdir(saved.cwd);
  }
  assert.ok(swapped > 0, "the landing build replaced the account boot");
  return out;
}

const root = pushDropLanding ? await buildLandingPage(`${given}-push-drop-landing`) : given;
const approvalWorker =
  pushApprovalNotices || pushDropDelivery ? await buildApprovalWorker() : undefined;
const documentRequests = [];
const server = createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const { pathname: path } = url;
  if (req.headers["sec-fetch-dest"] === "document") documentRequests.push(req.url ?? "/");
  if (path === "/service-worker.js" && approvalWorker !== undefined) {
    res.writeHead(200, { "Content-Type": "text/javascript" });
    res.end(approvalWorker);
    return;
  }
  const file = extname(path) ? path : "/index.html";
  void readFile(join(root, file)).then(
    (data) => {
      res.writeHead(200, { "Content-Type": types[extname(file)] ?? "application/octet-stream" });
      const hold = anchorLanding && /^\/_app\/immutable\/nodes\/0\.[\w-]+\.js$/u.test(path);
      return res.end(hold ? holdLandingGoto(data.toString()) : data);
    },
    () => res.writeHead(404).end(),
  );
});
await new Promise((resolve, reject) => {
  server.on("error", reject);
  server.listen(0, "127.0.0.1", resolve);
});
const origin = `http://127.0.0.1:${server.address().port}`;
const profile = await mkdtemp("/tmp/rime-r2-chromium-");
const chrome = spawn(
  process.env.CHROMIUM ?? "chromium",
  [
    "--headless",
    "--no-sandbox",
    "--disable-dev-shm-usage",
    "--disable-background-networking",
    "--disable-gpu",
    "--remote-debugging-port=0",
    `--user-data-dir=${profile}`,
    "about:blank",
  ],
  { stdio: "ignore" },
);

// oxlint-disable-next-line eslint/no-await-in-loop -- bounded polling for Chromium startup and page readiness
async function wait(action, label, attempts = 100) {
  // oxlint-disable eslint/no-await-in-loop
  for (let i = 0; i < attempts; i++) {
    try {
      const result = await action();
      if (result) return result;
    } catch {}
    await delay(100);
  }
  // oxlint-enable eslint/no-await-in-loop
  throw new Error(`Timed out waiting for ${label}`);
}

const invalidRunQuestions = () => [
  { type: "approval.tick", run_query: crypto.randomUUID() },
  { type: "approval.tick", account: "not-an-account", run_query: crypto.randomUUID() },
  { type: "rime.worker-run", nonce: crypto.randomUUID() },
];

// R1d-2 (t339-2): the real API 2 worker answers a run ID question only on a valid tick (with its account),
// never on a tick-shaped message without one or on a question alone, also right after the worker was stopped.
async function checkWorkerRun(evaluate, send, page) {
  const ask = (data) =>
    evaluate(`new Promise((resolve) => {
      const { port1, port2 } = new MessageChannel();
      const done = (value) => { port1.close(); resolve(value); };
      setTimeout(() => done(null), 1500);
      port1.onmessage = ({ data }) => done(data?.nonce === ${JSON.stringify(data.run_query ?? data.nonce)} ? data.run : "wrong nonce");
      navigator.serviceWorker.controller.postMessage(${JSON.stringify(data)}, [port2]);
    })`);
  const account = "c".repeat(64);
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
  const first = await ask({ type: "approval.tick", account, run_query: crypto.randomUUID() });
  assert.match(first ?? "", uuid, "a valid tick gets the run ID");
  for (const data of invalidRunQuestions())
    // oxlint-disable-next-line eslint/no-await-in-loop -- one question at a time, each waits for its own answer
    assert.equal(await ask(data), null, JSON.stringify(data));
  await send("ServiceWorker.enable", {}, page);
  await send("ServiceWorker.stopAllWorkers", {}, page);
  for (const data of invalidRunQuestions())
    // oxlint-disable-next-line eslint/no-await-in-loop -- as above
    assert.equal(await ask(data), null, `after stop: ${JSON.stringify(data)}`);
  const restarted = await ask({ type: "approval.tick", account, run_query: crypto.randomUUID() });
  assert.match(restarted ?? "", uuid, "a valid tick after a stop gets the run ID");
  assert.notEqual(restarted, first, "a new worker global has a new run ID");
  // oxlint-disable-next-line eslint/no-console -- browser test evidence
  console.log("--worker-run", JSON.stringify({ first, restarted }));
}

// Use the built worker and Chromium's real persistent notifications. The page
// holds the Web Lock to exercise a job push that cannot resolve its outcome.
// oxlint-disable-next-line eslint/max-lines-per-function -- Chromium instrumentation and its assertions share this browser case
async function checkPushNotices(evaluate, worker) {
  const account = "c".repeat(64);
  const job = "d".repeat(64);
  const tag = `rime-job:${account}:${job}`;
  const payload = { type: "job", account_id: account, job_id: job, deadline: 4_102_444_800 };
  await evaluate(`new Promise((resolve, reject) => {
    navigator.locks.request(${JSON.stringify(tag)}, () => new Promise(release => {
      self.releaseRimeTestJob = release;
      resolve();
    })).catch(reject);
  })`);
  try {
    const trace = await evaluate(
      `(async () => {
        const tag = ${JSON.stringify(tag)};
        const events = [];
        const show = self.registration.showNotification.bind(self.registration);
        const close = Notification.prototype.close;
        try {
          self.registration.showNotification = async (title, options) => {
            events.push(["show", options?.tag, options?.body]);
            await show(title, options);
          };
          Notification.prototype.close = function () {
            events.push(["close", this.tag]);
            return close.call(this);
          };
          const dispatch = async () => {
            const pending = [];
            const event = new PushEvent("push", { data: JSON.stringify(${JSON.stringify(payload)}) });
            event.waitUntil = promise => pending.push(promise);
            self.dispatchEvent(event);
            // waitUntil can be called again during an active event.
            for (let i = 0; i < pending.length; ++i) await pending[i];
            return (await self.registration.getNotifications({ tag })).map(({ body }) => body);
          };
          return { first: await dispatch(), second: await dispatch(), events };
        } finally {
          self.registration.showNotification = show;
          Notification.prototype.close = close;
        }
      })()`,
      worker,
    );
    assert.deepEqual(trace.first, ["新しい要求があります"]);
    assert.deepEqual(trace.second, trace.first);
    assert.deepEqual(trace.events, [
      ["show", tag, "新しい要求があります"],
      ["close", tag],
      ["show", tag, "新しい要求があります"],
    ]);
    // oxlint-disable-next-line eslint/no-console -- print evidence for the browser run
    console.log("--push-notices", trace);
  } finally {
    await evaluate("self.releaseRimeTestJob()");
  }
}

// oxlint-disable-next-line eslint/max-lines-per-function -- the three browser cases share one registered worker
async function checkPushApprovalNotices(evaluate, worker, gotoUrl, gotoExport) {
  const account = "c".repeat(64);
  const job = "d".repeat(64);
  const foregroundJob = "9".repeat(64);
  const deadline = Math.floor(Date.now() / 1000) + 300;
  const dispatch = (id, unavailable = false) =>
    evaluate(
      `(async () => {
      const calls = [];
      const show = self.registration.showNotification;
      const list = self.registration.getNotifications;
      self.registration.showNotification = async function (title, options) {
        calls.push({ tag: options?.tag, silent: options?.silent ?? false, body: options?.body, navigate: options?.navigate });
        await show.call(this, title, options);
      };
      if (${unavailable}) self.registration.getNotifications = () => Promise.reject(Error("fixture lookup unavailable"));
      try {
        const payload = ${JSON.stringify({ type: "job", account_id: account, job_id: id, deadline })};
        const started = performance.now();
        const pending = [];
        const event = new PushEvent("push", { data: JSON.stringify(payload) });
        event.waitUntil = promise => pending.push(promise);
        self.dispatchEvent(event);
        for (let i = 0; i < pending.length; ++i) await pending[i];
        const current = (await list.call(self.registration)).map(({ tag, data, body }) => ({
          tag, fence: data?.approvalFence, keys: Object.keys(data ?? {}).sort(), body, url: data?.url,
        }));
        return { calls, current, elapsed: performance.now() - started };
      } finally {
        self.registration.showNotification = show;
        self.registration.getNotifications = list;
      }
    })()`,
      worker,
    );
  const scoped = `rime-job:${account}:${job}`;
  const first = await dispatch(job);
  assert.ok(first.elapsed < 1500, `resolved approval push exceeded budget: ${first.elapsed} ms`);
  // The fixture session takes its own `now() + 300` a moment after this script, so its deadline can
  // fall on the next second. Accept only that one-second step and compare the rest exactly.
  const shownDeadline = Number(
    new URLSearchParams(String(first.calls[0]?.navigate ?? "").split("#")[1]).get("deadline"),
  );
  assert.ok(
    shownDeadline === deadline || shownDeadline === deadline + 1,
    JSON.stringify(first.calls),
  );
  assert.deepEqual(first.calls, [
    {
      tag: scoped,
      silent: false,
      body: "aaaaaaaa…aaaaaa · 接続の承認が必要です",
      navigate:
        origin + "/#approve&" + new URLSearchParams({ account, job, deadline: shownDeadline }),
    },
  ]);
  assert.equal(first.current.find(({ tag }) => tag === scoped)?.fence, 1, JSON.stringify(first));
  // R1d-2: the push, the committed ready form and its delivery carry the run ID of this SW global.
  const ring = await evaluate(
    `new Promise((resolve, reject) => {
      const open = indexedDB.open("rime");
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const request = open.result
          .transaction("worker_diagnostics", "readonly")
          .objectStore("worker_diagnostics")
          .get("events");
        request.onsuccess = () => { open.result.close(); resolve(request.result ?? []); };
        request.onerror = () => reject(request.error);
      };
    })`,
    worker,
  );
  const ofJob = ring.filter((row) => row.job === job);
  const run = ofJob.find((row) => row.event === "push-windows")?.run;
  assert.match(run ?? "", /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
  const pending = ofJob.find((row) => row.event === "pending");
  assert.deepEqual(
    { fence: pending?.fence, result: pending?.result, run: pending?.run },
    { fence: 1, result: "ready", run },
    JSON.stringify(ofJob),
  );
  const delivery = ofJob.filter((row) => row.event.startsWith("approval-"));
  assert.ok(delivery.length > 0, JSON.stringify(ofJob));
  assert.ok(
    delivery.every((row) => row.run === run),
    JSON.stringify(delivery),
  );
  // This fixture's first outcome is already awaiting approval: the job is never run, so no `ask-stored`
  // (deferred) row is written. What happens is the commit of the ready form, then its delivery.
  const order = JSON.stringify(ofJob.map(({ event }) => event));
  const committed = ofJob.findIndex((row) => row.event === "pending");
  const delivered = ofJob.findIndex((row) => row.event.startsWith("approval-"));
  assert.ok(committed >= 0 && delivered >= 0, order);
  assert.ok(committed < delivered, order);
  const repeat = await dispatch(job);
  const common = [
    {
      tag: "rime-update",
      silent: true,
      body: "承認を待っている要求があります",
      navigate: origin + "/",
    },
  ];
  assert.deepEqual(repeat.calls, common);
  // R1d-1 (#119) added the diagnostic `attempt` and `reason` to every issued notice (notification-cleanup.ts).
  assert.deepEqual(repeat.current.find(({ tag }) => tag === "rime-update")?.keys, [
    "attempt",
    "instance",
    "reason",
    "shownAt",
    "url",
  ]);
  assert.equal(repeat.current.find(({ tag }) => tag === "rime-update")?.url, "/");
  assert.equal(repeat.current.filter(({ tag }) => tag === scoped).length, 1);
  const route = "/confirm?" + new URLSearchParams({ account, job: foregroundJob, deadline });
  await evaluate(`(async () => {
    const { [${JSON.stringify(gotoExport)}]: goto } = await import(${JSON.stringify(gotoUrl)});
    await goto(${JSON.stringify(route)});
  })()`);
  assert.ok(
    (await evaluate("location.pathname + location.search + '|'+document.visibilityState")).endsWith(
      "|visible",
    ),
  );
  const foreground = await dispatch(foregroundJob);
  assert.deepEqual(foreground.calls, common);
  assert.ok(!foreground.current.some(({ tag }) => tag.endsWith(foregroundJob)));
  assert.equal(
    foreground.current.find(({ tag }) => tag === "rime-update")?.body,
    "承認を待っている要求があります",
  );
  const unknown = await dispatch(job, true);
  assert.deepEqual(unknown.calls, [{ ...common[0], silent: false }]);
  assert.equal(unknown.current.find(({ tag }) => tag === "rime-update")?.url, "/");
  assert.equal(unknown.current.filter(({ tag }) => tag === scoped).length, 1);
  // oxlint-disable-next-line eslint/no-console -- browser test evidence
  console.log("--push-approval-notices", JSON.stringify({ first, repeat, foreground, unknown }));
}

// R1d-2 body: with the drop injected, a real push saves the ready form while no window receives a hint (the iPhone
// shape: a broadcast with no receiver and 0 windows). The page's own watcher must then find it by reading the
// mailbox (`e2e/approval-poll.spec.ts`).
// oxlint-disable-next-line eslint/max-lines-per-function -- one push, its ring rows, the page's receivers and the saved row
async function checkPushDropDelivery(evaluate, worker) {
  const account = "c".repeat(64);
  // The fixture session's device (`test-confirmation-session.ts`).
  const device = "e".repeat(64);
  const job = "7".repeat(64);
  const deadline = Math.floor(Date.now() / 1000) + 300;
  await evaluate(`(() => {
    window.rimeHints = [];
    const record = (transport) => ({ data }) => {
      if (data?.type === "approval.changed") window.rimeHints.push([transport, data.job]);
    };
    window.rimeHintChannel = new BroadcastChannel("rime-shared-approval");
    window.rimeHintChannel.addEventListener("message", record("broadcast"));
    navigator.serviceWorker.addEventListener("message", record("message"));
  })()`);
  await evaluate(
    `(async () => {
      const payload = ${JSON.stringify({ type: "job", account_id: account, job_id: job, deadline })};
      const pending = [];
      const event = new PushEvent("push", { data: JSON.stringify(payload) });
      event.waitUntil = (promise) => pending.push(promise);
      self.dispatchEvent(event);
      for (let i = 0; i < pending.length; ++i) await pending[i].catch(() => {});
    })()`,
    worker,
  );
  const ring = await evaluate(
    `new Promise((resolve, reject) => {
      const open = indexedDB.open("rime");
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const request = open.result
          .transaction("worker_diagnostics", "readonly")
          .objectStore("worker_diagnostics")
          .get("events");
        request.onsuccess = () => { open.result.close(); resolve(request.result ?? []); };
        request.onerror = () => reject(request.error);
      };
    })`,
    worker,
  );
  const ofJob = ring.filter((row) => row.job === job);
  const events = JSON.stringify(ofJob.map(({ event, count }) => [event, count]));
  assert.deepEqual(
    ofJob.filter((row) => row.event === "pending").map(({ result }) => result),
    ["ready"],
    events,
  );
  assert.ok(
    ofJob.some((row) => row.event === "approval-broadcast-ok"),
    events,
  );
  assert.deepEqual(
    ofJob.filter((row) => row.event === "approval-message-clients").map(({ count }) => count),
    [0],
    events,
  );
  assert.ok(!ofJob.some((row) => row.event === "approval-message-ok"), events);
  // The page really was there: the push itself saw it, but no hint arrived.
  assert.ok(
    ofJob.some((row) => row.event === "push-windows" && row.controlled === 1),
    events,
  );
  await delay(500);
  assert.deepEqual(await evaluate("window.rimeHints"), []);
  const saved = await evaluate(`new Promise((resolve, reject) => {
    const open = indexedDB.open("rime");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const request = open.result
        .transaction("approval_mailbox", "readonly")
        .objectStore("approval_mailbox")
        .get(${JSON.stringify(["shared", account, device, job])});
      request.onsuccess = () => {
        open.result.close();
        resolve(request.result && { phase: request.result.phase, fence: request.result.fence });
      };
      request.onerror = () => reject(request.error);
    };
  })`);
  assert.deepEqual(saved, { phase: "ready", fence: 1 });
  // In the same worker, a page-started resume of the same job is delivered as usual (only the push's own job
  // handling is dropped): clear the saved form so the resume projects it again, then expect both hints.
  await evaluate(`new Promise((resolve, reject) => {
    const open = indexedDB.open("rime");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const tx = open.result.transaction("approval_mailbox", "readwrite");
      tx.objectStore("approval_mailbox").delete(${JSON.stringify(["shared", account, device, job])});
      tx.oncomplete = () => { open.result.close(); resolve(); };
      tx.onerror = () => reject(tx.error);
    };
  })`);
  await evaluate(
    `navigator.serviceWorker.controller.postMessage(${JSON.stringify({ type: "approval.resume", account, job })})`,
  );
  const received = await wait(async () => {
    const hints = await evaluate("window.rimeHints");
    return hints.some(([transport]) => transport === "broadcast") &&
      hints.some(([transport]) => transport === "message")
      ? hints
      : null;
  }, "page-started delivery");
  assert.ok(
    received.every(([, hinted]) => hinted === job),
    JSON.stringify(received),
  );
  const after = (
    await evaluate(
      `new Promise((resolve, reject) => {
        const open = indexedDB.open("rime");
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const request = open.result
            .transaction("worker_diagnostics", "readonly")
            .objectStore("worker_diagnostics")
            .get("events");
          request.onsuccess = () => { open.result.close(); resolve(request.result ?? []); };
          request.onerror = () => reject(request.error);
        };
      })`,
      worker,
    )
  ).filter((row) => row.job === job);
  const resumed = after.slice(ofJob.length);
  assert.ok(
    resumed.some((row) => row.event === "approval-message-clients" && row.count === 1),
    JSON.stringify(resumed.map(({ event, count }) => [event, count])),
  );
  assert.ok(
    resumed.some((row) => row.event === "approval-message-ok"),
    JSON.stringify(resumed.map(({ event, count }) => [event, count])),
  );
  // oxlint-disable-next-line eslint/no-console -- browser test evidence
  console.log(
    "--push-drop-delivery",
    events,
    JSON.stringify(saved),
    JSON.stringify(resumed.map(({ event, count }) => [event, count])),
    JSON.stringify(received),
  );
}

// R1d-2 body, one trial (t365-2 1): with the push's own hints dropped, the real fixture worker saves the waiting
// approval; the product page (home, the same account and device) finds it by its periodic read with no hint,
// lands on the confirmation, and the confirmation shows the ready form.
// oxlint-disable-next-line eslint/max-lines-per-function -- one push, the page's discovery, landing and form
async function checkPushDropLanding(evaluate, worker) {
  const account = "c".repeat(64);
  const job = "6".repeat(64);
  const deadline = Math.floor(Date.now() / 1000) + 300;
  const ring = (session) =>
    evaluate(
      `new Promise((resolve, reject) => {
        const open = indexedDB.open("rime");
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const request = open.result
            .transaction("worker_diagnostics", "readonly")
            .objectStore("worker_diagnostics")
            .get("events");
          request.onsuccess = () => { open.result.close(); resolve(request.result ?? []); };
          request.onerror = () => reject(request.error);
        };
      })`,
      session,
    );
  // The product layout is ready on home with the fixture account (the tab bar shows only when ready).
  await wait(
    () => evaluate('location.pathname === "/" && document.querySelector("nav.tabbar") !== null'),
    "the product home with a ready account",
  );
  // Let the watcher's first read find the mailbox empty.
  await delay(800);
  await evaluate(`(() => {
    window.rimeHints = [];
    const record = (transport) => ({ data }) => {
      if (data?.type === "approval.changed") window.rimeHints.push([transport, data.job]);
    };
    window.rimeHintChannel = new BroadcastChannel("rime-shared-approval");
    window.rimeHintChannel.addEventListener("message", record("broadcast"));
    navigator.serviceWorker.addEventListener("message", record("message"));
  })()`);
  const pushed = Date.now();
  await evaluate(
    `(async () => {
      const payload = ${JSON.stringify({ type: "job", account_id: account, job_id: job, deadline })};
      const pending = [];
      const event = new PushEvent("push", { data: JSON.stringify(payload) });
      event.waitUntil = (promise) => pending.push(promise);
      self.dispatchEvent(event);
      for (let i = 0; i < pending.length; ++i) await pending[i].catch(() => {});
    })()`,
    worker,
  );
  // The deadline in the URL is the one the worker saved with the form.
  const landing = `location.pathname === "/confirm" && new URLSearchParams(location.search).get("job") === ${JSON.stringify(job)} && new URLSearchParams(location.search).get("account") === ${JSON.stringify(account)}`;
  await wait(() => evaluate(landing), "the automatic landing on the confirmation").catch(
    async (error) => {
      const seen = (await ring()).filter((row) =>
        [row.event.startsWith("approval-"), row.job === job].includes(true),
      );
      // oxlint-disable-next-line eslint/no-console -- failure evidence
      console.warn(
        "landing not reached",
        await evaluate("location.pathname + location.search"),
        JSON.stringify(
          seen.map(({ event, trigger, count, result }) => [event, trigger ?? count ?? result]),
        ),
      );
      throw error;
    },
  );
  const landed = Date.now() - pushed;
  await wait(
    async () =>
      (await ring()).some(
        (row) => row.event === "confirmation-stage" && row.job === job && row.result === "ready",
      ),
    "the ready confirmation form",
  );
  assert.ok(
    await evaluate(
      '[...document.querySelectorAll("button")].some((b) => b.textContent.trim() === "拒否" && !b.disabled)',
    ),
    "the decision buttons are shown",
  );
  // In the shared ring (worker and page): the push saved the form and delivered to no window; the page found it
  // by its periodic read and navigated by itself before any hint was received. After the landing, the
  // confirmation's own resume (page-started, not dropped) may deliver hints; the form gets ready either way.
  const rows = (await ring()).filter((row) => row.job === job);
  const events = JSON.stringify(
    rows.map(({ event, count, trigger, result, source }) => [
      event,
      count ?? trigger ?? result ?? source,
    ]),
  );
  const at = (test) => rows.findIndex((row) => test(row));
  const saved = at((row) => row.event === "pending" && row.result === "ready");
  const none = at((row) => row.event === "approval-message-clients");
  const found = at((row) => row.event === "approval-found");
  const routed = at(
    (row) => row.event === "confirmation-route-requested" && row.source === "automatic",
  );
  const ready = at((row) => row.event === "confirmation-stage" && row.result === "ready");
  const received = at((row) => /^approval-(?:broadcast|message)-received$/u.test(row.event));
  assert.ok(saved >= 0 && none > saved && rows[none].count === 0, events);
  assert.equal(rows[found]?.trigger, "timer", events);
  assert.ok(found > saved && routed > found && ready > routed, events);
  assert.ok(received === -1 || received > routed, events);
  // oxlint-disable-next-line eslint/no-console -- browser test evidence
  console.log(
    "--push-drop-landing",
    JSON.stringify({
      landedMs: landed,
      hintsAfterLanding: await evaluate("window.rimeHints.length"),
    }),
    events,
  );
}

// oxlint-disable-next-line eslint/max-lines-per-function -- All three browser events share the same routing assertions.
async function checkAnchorLanding(evaluate, open, gotoUrl, gotoExport, tap) {
  const account = "a".repeat(64);
  const job = "b".repeat(64);
  const params = new URLSearchParams({ account, job, deadline: "2000" });
  const fragment = "#approve&" + params;
  const target = "/confirm?" + params;
  for (const source of ["load", "hashchange", "pageshow"]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Each case starts in a fresh document.
    await open(source === "load" ? "/" + fragment : "/");
    // oxlint-disable-next-line eslint/no-await-in-loop -- Loading the module waits for the client router.
    await wait(
      () =>
        evaluate(
          `import(${JSON.stringify(gotoUrl)}).then(m => typeof m[${JSON.stringify(gotoExport)}] === "function" && !!document.querySelector(".shell"))`,
        ),
      "anchor-ready document",
    );
    if (source !== "load") {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Observe the actual window location and history API.
      await evaluate(`(() => {
        window.anchorDocument = true;
        const fragment = ${JSON.stringify(fragment)};
        if (${source === "hashchange"}) location.hash = fragment;
        else {
          history.replaceState(history.state, "", "/" + fragment);
          dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
        }
      })()`);
    }
    // oxlint-disable-next-line eslint/no-await-in-loop -- Wait for the client-side route to commit.
    await wait(
      () =>
        evaluate(
          `location.pathname + location.search + location.hash === ${JSON.stringify(target)}`,
        ),
      source + " confirmation",
    );
    // oxlint-disable-next-line eslint/no-await-in-loop -- Check the actual browser after routing.
    assert.equal(await evaluate("Boolean(window.anchorDocument)"), source !== "load");
    // oxlint-disable-next-line eslint/no-await-in-loop -- The worker click arrives on the same document.
    await tap();
    // oxlint-disable-next-line eslint/no-await-in-loop -- Observe the document and URL after the fallback click.
    assert.equal(await evaluate("location.pathname + location.search + location.hash"), target);
    // oxlint-disable-next-line eslint/no-await-in-loop -- A redundant document load clears this stamp.
    assert.equal(await evaluate("Boolean(window.anchorDocument)"), source !== "load");
    assert.ok(
      !documentRequests.some((path) => path.includes(job)),
      "the anchor has no job ID in document requests",
    );
  }
  // oxlint-disable-next-line eslint/no-console -- print evidence for the browser run
  console.log(
    "--anchor-landing: load, hashchange and pageshow routed without an extra document request",
  );
}

// oxlint-disable-next-line eslint/max-lines-per-function -- Keep each starting route and its document assertions together.
async function checkCrossRouteLanding(evaluate, open) {
  const account = "e".repeat(64);
  const job = "f".repeat(64);
  const params = new URLSearchParams({ account, job, deadline: "2000" });
  const fragment = "#approve&" + params;
  const target = "/confirm?" + params;
  for (const start of ["/connect", "/?sheet=connect"]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Complete each start state before opening the next.
    await open(start);
    // oxlint-disable-next-line eslint/no-await-in-loop -- The shell installs the landing listeners.
    await wait(
      () =>
        evaluate(
          `location.pathname + location.search === ${JSON.stringify(start)} && Boolean(document.querySelector(".shell"))`,
        ),
      "start route shell",
    );
    // oxlint-disable-next-line eslint/no-await-in-loop -- Exercise the existing document with an invalid attachment.
    await evaluate(
      `(() => { window.anchorDocument = true; location.hash = ${JSON.stringify(fragment)}; })()`,
    );
    // oxlint-disable-next-line eslint/no-await-in-loop -- The rejected anchor is removed on hashchange.
    await wait(
      () =>
        evaluate(
          `window.anchorDocument && location.pathname + location.search + location.hash === ${JSON.stringify(start)}`,
        ),
      "rejected anchor removed on the start route",
    );
    const firstRequest = documentRequests.length;
    // oxlint-disable-next-line eslint/no-await-in-loop -- Simulate the absolute URL that native navigation supplies.
    await evaluate(`location.assign(${JSON.stringify("/" + fragment)})`);
    // oxlint-disable-next-line eslint/no-await-in-loop -- A new document loads the shell before the router commits.
    await wait(
      () =>
        evaluate(
          `!window.anchorDocument && location.pathname + location.search + location.hash === ${JSON.stringify(target)}`,
        ),
      "canonical anchor opens confirmation",
    );
    assert.deepEqual(documentRequests.slice(firstRequest), ["/"]);
  }
  await open("/diagnostics");
  const trace = await wait(async () => {
    const content = await evaluate('document.querySelector("pre")?.textContent');
    return content?.match(/ approval-landed job=/gu)?.length >= 2 ? content : null;
  }, "normal approval landing diagnostics");
  assert.match(trace, /approval-anchor-rejected source=hashchange route=connect result=path/u);
  assert.match(trace, /approval-anchor-rejected source=hashchange route=home result=search/u);
  assert.ok(trace.includes(`approval-anchor-accepted job=${job} source=load route=home`));
  assert.ok(trace.includes(`confirmation-route-committed job=${job} source=native`));
  assert.ok(trace.includes(`approval-landed job=${job}`));
  assert.ok(!trace.includes(account) && !trace.includes(fragment) && !trace.includes("?sheet="));
}

// oxlint-disable-next-line eslint/max-lines-per-function -- Both outcomes share the suspended browser navigation fixture.
async function checkPendingLanding(evaluate, open, tap, target) {
  const atTarget = `location.pathname + location.search + location.hash === ${JSON.stringify(target)}`;
  const start = async () => {
    await open("/");
    await wait(
      () => evaluate('location.pathname === "/" && Boolean(document.querySelector(".shell"))'),
      "home layout",
    );
    await evaluate(`(() => {
      window.anchorDocument = true;
      window.rimeTestLanding = go => new Promise((resolve, reject) => {
        window.rimeTestRelease = () => resolve(go());
        window.rimeTestReject = () => reject(Error("fixture goto failure"));
      });
      location.hash = ${JSON.stringify("#approve&" + target.slice("/confirm?".length))};
    })()`);
    await wait(
      () => evaluate("Boolean(window.rimeTestRelease) && !location.hash"),
      "pending landing after fragment removal",
    );
  };

  await start();
  await tap();
  assert.equal(
    await evaluate("location.pathname"),
    "/",
    "the late click leaves the pending landing in charge",
  );
  assert.equal(await evaluate("window.anchorDocument"), true);
  await evaluate("window.rimeTestRelease()");
  await wait(() => evaluate(atTarget), "released client-side landing");
  assert.equal(await evaluate("window.anchorDocument"), true);
  assert.ok(!documentRequests.includes(target), "the pending landing must not load a document");

  await start();
  await evaluate("window.rimeTestReject()");
  await wait(
    () => evaluate(`${atTarget} && Boolean(document.querySelector(".shell"))`),
    "document fallback after goto rejection",
  );
  assert.equal(await evaluate("window.anchorDocument"), undefined);
  assert.ok(
    documentRequests.includes(target),
    "the fallback loads the validated confirmation route",
  );
  // oxlint-disable-next-line eslint/no-console -- evidence from the browser and local HTTP server
  console.log(
    "--anchor-landing: click deduplicated while goto was pending; rejected goto fell back to a document load",
  );
}

async function dispatchF2Probe(evaluate, worker, id, variant) {
  const payload = { type: "notification_probe", variant: "v3", reservation_id: id };
  await evaluate(
    `(async () => {
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open("rime");
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      try {
        await new Promise((resolve, reject) => {
          const tx = db.transaction("worker_diagnostics", "readwrite");
          tx.oncomplete = resolve;
          tx.onabort = () => reject(tx.error);
          tx.objectStore("worker_diagnostics").put(
            [{ id: ${JSON.stringify(id)}, expires: Date.now() + 60000, f2: ${JSON.stringify(variant)} }],
            "notification-probe-f2",
          );
        });
      } finally { db.close(); }
      const event = new PushEvent("push", { data: ${JSON.stringify(JSON.stringify(payload))} });
      const pending = [];
      event.waitUntil = promise => pending.push(promise);
      self.dispatchEvent(event);
      self.rimeTestF2 = Promise.all(pending).then(() => true);
    })()`,
    worker,
  );
  // Runtime.evaluate has a 5 s timeout, so do not await the long variant in a CDP call.
  await wait(
    () => evaluate("Promise.race([self.rimeTestF2, Promise.resolve(false)])", worker),
    variant,
    160,
  );
}

async function checkF2Probe(evaluate, reloadDiagnostics, worker, variant) {
  const id = crypto.randomUUID();
  await dispatchF2Probe(evaluate, worker, id, variant);
  await reloadDiagnostics();
  const lines = await wait(async () => {
    const content = await evaluate('document.querySelector("pre")?.textContent');
    const matching = content?.split("\n").filter((line) => line.includes(id));
    return matching?.some((line) => line.includes("probe-count-end")) ? matching : null;
  }, `${variant} diagnostic counts`);
  for (const [event, count] of [
    ["probe-received", ""],
    ["probe-shown", ""],
    ["probe-count-shown", " count=1"],
    ["probe-close", ""],
    ["probe-count-closed", " count=0"],
    ["probe-count-end", " count=0"],
  ])
    assert.ok(
      lines.some((line) =>
        line.endsWith(`${id} ${event}${count} variant=${variant.toUpperCase()}`),
      ),
    );
  assert.equal(lines.filter((line) => line.includes(" probe-showing ")).length, 1);
  // oxlint-disable-next-line eslint/no-console -- evidence from Chromium and the built SW
  console.log(lines.join("\n"));
}

let socket;
try {
  const [port, path] = await wait(
    async () => (await readFile(join(profile, "DevToolsActivePort"), "utf8")).split("\n"),
    "Chromium",
  );
  socket = new WebSocket(`ws://127.0.0.1:${port}${path}`);
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", reject, { once: true });
  });
  let sequence = 0;
  const messages = new Map();
  socket.addEventListener("message", ({ data }) => {
    const result = JSON.parse(data);
    if ((pushApprovalNotices || pushDropDelivery) && result.method === "Runtime.consoleAPICalled") {
      // oxlint-disable-next-line eslint/no-console -- fixture warnings help diagnose browser integration failures
      console.warn(
        "fixture worker",
        result.params.args.map(({ value }) => value),
      );
    }
    messages.get(result.id)?.(result);
  });
  const send = async (method, params = {}, sessionId) => {
    const id = ++sequence;
    const response = new Promise((resolve) => {
      messages.set(id, resolve);
    });
    socket.send(JSON.stringify({ id, method, params, sessionId }));
    try {
      const reply = await Promise.race([response, delay(5000, null, { ref: false })]);
      if (!reply) throw new Error(`CDP timeout: ${method}`);
      if (reply.error) throw new Error(JSON.stringify(reply.error));
      return reply.result;
    } finally {
      messages.delete(id);
    }
  };
  const { targetInfos } = await send("Target.getTargets");
  const target = targetInfos.find(({ type }) => type === "page");
  const attach = async (targetId) =>
    (await send("Target.attachToTarget", { targetId, flatten: true })).sessionId;
  const page = await attach(target.targetId);
  const evaluate = async (expression, session = page) => {
    const result = await send(
      "Runtime.evaluate",
      {
        expression,
        awaitPromise: true,
        returnByValue: true,
        userGesture: true,
      },
      session,
    );
    if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
    return result.result.value;
  };
  await send("Browser.grantPermissions", { origin, permissions: ["notifications"] });
  await send("Page.navigate", { url: origin + "/" }, page);
  await wait(() => evaluate("navigator.serviceWorker?.controller?.scriptURL"), "root controller");

  const workerTarget = await wait(
    async () =>
      (await send("Target.getTargets")).targetInfos.find(
        ({ type, url }) => type === "service_worker" && url.startsWith(origin),
      ),
    "worker target",
  );
  const worker = await attach(workerTarget.targetId);
  if (pushApprovalNotices || pushDropDelivery) await send("Runtime.enable", {}, worker);
  if (pushNotices) await checkPushNotices(evaluate, worker);
  if (pushDropDelivery && !pushDropLanding) await checkPushDropDelivery(evaluate, worker);
  // Use the same compiled SvelteKit goto export as the application's layout.
  const nodes = join(root, "_app/immutable/nodes");
  const layoutName = (await readdir(nodes)).find((file) => file.startsWith("0."));
  assert.ok(layoutName, "SvelteKit root layout");
  const layout = await readFile(join(nodes, layoutName), "utf8");
  const localName = layout.match(/([\w$]+)\([\w$]+\(`\/confirm\?\$\{/u)?.[1];
  assert.ok(localName, "layout's SvelteKit goto call");
  const imports = [...layout.matchAll(/import\s*\{([^}]+)\}\s*from\s*"([^"]+)"/gu)];
  const gotoModule = imports.find(([, names]) =>
    names.split(",").some(
      (entry) =>
        entry
          .trim()
          .split(/\s+as\s+/u)
          .at(-1) === localName,
    ),
  );
  assert.ok(gotoModule, "layout's SvelteKit goto import");
  const [, names, modulePath] = gotoModule;
  const gotoExport = names
    .split(",")
    .map((entry) => entry.trim().split(/\s+as\s+/u))
    .find((entry) => entry.at(-1) === localName)[0];
  const gotoUrl = new URL(modulePath, origin + "/_app/immutable/nodes/" + layoutName).href;
  if (pushApprovalNotices) await checkPushApprovalNotices(evaluate, worker, gotoUrl, gotoExport);

  const account = "a".repeat(64);
  const job = "b".repeat(64);
  const confirmation = "/confirm?" + new URLSearchParams({ account, job });
  const current = confirmation + "&deadline=3000";
  const clicked = confirmation + "&deadline=2000";
  const later = confirmation + "&deadline=2500";
  const start = focusOnly ? "/diagnostics" : current;
  await evaluate(`(async () => {
    window.confirmationDocument = crypto.randomUUID();
    const { [${JSON.stringify(gotoExport)}]: goto } = await import(${JSON.stringify(gotoUrl)});
    window.gotoConfirmationTest = goto;
    if (${moveDuringRequery}) await goto("/devices");
    await goto(${JSON.stringify(start)});
  })()`);
  const documentId = await evaluate("window.confirmationDocument");
  assert.ok(documentId, "goto kept the original document");
  assert.equal(await evaluate("location.pathname + location.search"), start);

  const clientUrls = await evaluate(
    `(async () => (await self.clients.matchAll({ type: "window" }))
    .map(({ url }) => url))()`,
    worker,
  );
  assert.deepEqual(clientUrls, [origin + "/"], "Chromium still reports the loaded document URL");

  if (routeTimeout || focusOnly) {
    await evaluate(
      `(() => {
      const original = WindowClient.prototype.postMessage;
      let routes = 0;
      WindowClient.prototype.postMessage = function (message, ...rest) {
        if (${routeTimeout} && message.type === "rime.confirm-route") return;
        if (${moveDuringRequery} && message.type === "rime.confirm-route" && ++routes === 2) {
          self.releaseRoute = () => original.call(this, message, ...rest);
          return;
        }
        if (${directFails} && message.type === "rime.navigate")
          throw new Error("direct message unavailable");
        return original.call(this, message, ...rest);
      };
      if (${allHintsFail || focusOnly}) {
        const post = BroadcastChannel.prototype.postMessage;
        BroadcastChannel.prototype.postMessage = function (message) {
          if (message.type === "rime.confirm-wake") throw new Error("broadcast unavailable");
          return post.call(this, message);
        };
        WindowClient.prototype.focus = function () {
          return ${focusOnly} ? Promise.resolve(this) : Promise.reject(new Error("focus unavailable"));
        };
      }
      if (${concurrentTaps}) {
        const originalNavigate = WindowClient.prototype.navigate;
        self.navigationRequests = [];
        WindowClient.prototype.navigate = async function (url) {
          self.navigationRequests.push(url);
          // Keep the first operation in flight long enough for both clicks to attempt the fallback.
          await new Promise(resolve => setTimeout(resolve, 120));
          return originalNavigate.call(this, url);
        };
      }
    })()`,
      worker,
    );
  }

  const clickNotification = async (withNavigate = false) => {
    const targets = concurrentTaps ? [clicked, later] : [clicked];
    await evaluate(`(async () => {
      const registration = await navigator.serviceWorker.ready;
      await Promise.all(${JSON.stringify(targets)}.map((url, index) =>
        registration.showNotification("Rime local regression", {
          tag: "rime-local-same-job-" + index, data: { url },
          ...(${withNavigate} ? { navigate: location.origin + "/#approve&" + new URL(url, location.origin).search.slice(1) } : {})
        })));
    })()`);
    await evaluate(
      `(async () => {
      const notices = await Promise.all(${JSON.stringify(targets)}.map((_, index) =>
        self.registration.getNotifications({ tag: "rime-local-same-job-" + index })));
      const pending = [];
      for (const [notice] of notices) {
        if (!notice) throw Error("Expected a real notification");
        if (${withNavigate} && notice.navigate) throw Error("This Chromium did not ignore navigate");
        const event = new Event("notificationclick");
        Object.defineProperty(event, "notification", { value: notice });
        event.waitUntil = promise => pending.push(promise);
        self.dispatchEvent(event);
      }
      await Promise.all(pending);
    })()`,
      worker,
    );
  };
  const tap = clickNotification();
  if (moveDuringRequery) {
    await evaluate(
      `(async () => {
      while (!self.releaseRoute) await new Promise(resolve => setTimeout(resolve, 5));
    })()`,
      worker,
    );
    await evaluate('window.gotoConfirmationTest("/devices")');
    assert.equal(await evaluate("window.confirmationDocument"), documentId);
    await evaluate("self.releaseRoute()", worker);
  }
  await tap;
  let destination = focusOnly ? clicked : current;
  if (concurrentTaps) {
    const requested = await evaluate("self.navigationRequests", worker);
    assert.equal(requested.length, 1, "concurrent clicks share one WindowClient.navigate call");
    destination = new URL(requested[0]).pathname + new URL(requested[0]).search;
    assert.ok([clicked, later].includes(destination));
  }
  if (moveDuringRequery) destination = "/devices";
  assert.equal(await evaluate("location.pathname + location.search"), destination);
  if (focusOnly && !moveDuringRequery)
    assert.equal(await evaluate("window.confirmationDocument"), undefined);
  else assert.equal(await evaluate("window.confirmationDocument"), documentId);
  assert.equal(
    (await send("Target.getTargets")).targetInfos.filter(({ type }) => type === "page").length,
    1,
  );
  await send("Page.navigate", { url: origin + "/diagnostics" }, page);
  const trace = await wait(async () => {
    const content = await evaluate('document.querySelector("pre")?.textContent');
    const expected =
      allHintsFail || moveDuringRequery
        ? "click-failed"
        : focusOnly
          ? "click-navigate-ok"
          : "click-page-received job=";
    return content?.includes(expected) ? content : null;
  }, "the notification click outcome");
  assert.match(trace, /click-clients[^\n]* count=1/u);
  assert.doesNotMatch(trace, /click-open/u);
  if (allHintsFail) {
    assert.match(trace, /click-focus-failed[\s\S]*click-message-failed[\s\S]*click-failed/u);
    assert.doesNotMatch(trace, /click-navigate|click-done/u);
  } else if (moveDuringRequery) {
    assert.match(trace, /click-focus-ok[\s\S]*click-message-failed[\s\S]*click-failed/u);
    assert.doesNotMatch(trace, /click-navigate|click-done/u);
  } else if (focusOnly) {
    assert.match(
      trace,
      /click-focus-ok[\s\S]*click-message-failed[\s\S]*click-navigate-ok[\s\S]*click-done/u,
    );
  } else {
    assert.match(trace, /click-done/u);
    assert.doesNotMatch(trace, /click-navigate/u);
  }
  // oxlint-disable-next-line eslint/no-console -- output the diagnostic evidence for the browser run
  console.log(mode ?? "same job via SvelteKit goto", trace);
  if (mode === "--route-timeout" || mode === "--broadcast-only") {
    await clickNotification();
    await wait(
      () => evaluate(`location.pathname + location.search === ${JSON.stringify(clicked)}`),
      "the page to apply the notification hint",
    );
    await send("Page.navigate", { url: origin + "/diagnostics" }, page);
    const secondTrace = await wait(async () => {
      const content = await evaluate('document.querySelector("pre")?.textContent');
      return content?.match(/ click-done$/gmu)?.length === 2 ? content : null;
    }, "both processed clicks");
    assert.doesNotMatch(secondTrace, /click-navigate|click-open/u);
  }

  if (anchorLanding) {
    await checkAnchorLanding(
      evaluate,
      (route) => send("Page.navigate", { url: origin + route }, page),
      gotoUrl,
      gotoExport,
      () => clickNotification(true),
    );
    await checkPendingLanding(
      evaluate,
      (route) => send("Page.navigate", { url: origin + route }, page),
      () => clickNotification(true),
      clicked,
    );
    await checkCrossRouteLanding(evaluate, (route) =>
      send("Page.navigate", { url: origin + route }, page),
    );
  }

  // With no registered account, a job push can display only the method-neutral fallback.
  const push = { type: "job", account_id: account, job_id: job, deadline: 4_102_444_800 };
  const notices = await evaluate(
    `(async () => {
    const event = new PushEvent("push", { data: ${JSON.stringify(JSON.stringify(push))} });
    const pending = [];
    event.waitUntil = promise => pending.push(promise);
    self.dispatchEvent(event);
    await Promise.all(pending);
    return (await self.registration.getNotifications({ tag: ${JSON.stringify(`rime-job:${account}:${job}`)} }))
      .map(({ body, data }) => ({ body, attempt: data.attempt }));
  })()`,
    worker,
  );
  assert.deepEqual(
    notices.map(({ body }) => body),
    ["新しい要求があります"],
  );
  const attempt = notices[0].attempt;
  await evaluate(
    `[...document.querySelectorAll("button")].find(b => b.textContent === "更新").click()`,
  );
  const pushTrace = await wait(async () => {
    const content = await evaluate('document.querySelector("pre")?.textContent');
    return content?.includes(attempt + " notice-general") ? content : null;
  }, "the displayed general notice diagnostic");
  for (const event of [
    "push-received",
    "push-windows",
    "notice-lookup-ok",
    "notice-general",
    "notification-issued",
  ])
    assert.ok(pushTrace.includes(`${attempt} ${event} job=${job}`));
  assert.match(pushTrace, /push-windows .* controlled=1 uncontrolled=0/u);
  assert.match(pushTrace, /notification-issued .* instance=[0-9a-f-]{36} notice=general/u);
  assert.match(trace, /click-windows .* controlled=1 uncontrolled=0/u);
  if (probeF2) {
    const reload = () => send("Page.navigate", { url: origin + "/diagnostics" }, page);
    await checkF2Probe(evaluate, reload, worker, "f2");
    await checkF2Probe(evaluate, reload, worker, "f2_5");
    await checkF2Probe(evaluate, reload, worker, "f2_10");
  }
  if (workerRun) await checkWorkerRun(evaluate, send, page);
  if (pushDropLanding) {
    await send("Page.navigate", { url: origin + "/" }, page);
    await checkPushDropLanding(evaluate, worker);
  }
} finally {
  socket?.close();
  await new Promise((resolve) => {
    if (chrome.exitCode !== null || chrome.signalCode !== null) {
      resolve();
      return;
    }
    chrome.once("exit", resolve);
    chrome.kill();
  });
  server.close();
  await rm(profile, { recursive: true, force: true, maxRetries: 4 }).catch(() => {});
}
