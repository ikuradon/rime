import { appendFileSync, readFileSync } from "node:fs";
import { loadavg } from "node:os";
import { join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";

/** @typedef {import("@playwright/test").Request} Request */
/** @typedef {{ requestId: number, kind: string, started: number }} Pending */

let registration = 0;
const SLOW_MS = 2000;

/**
 * Linux PSI `some` avg10 (percent of the last 10 s in which a task waited), or null without PSI.
 * @param {"cpu" | "io"} kind
 */
function pressure(kind) {
  try {
    const match = /^some avg10=([0-9.]+)/mu.exec(readFileSync(`/proc/pressure/${kind}`, "utf8"));
    return match?.[1] === undefined ? null : Number(match[1]);
  } catch {
    return null;
  }
}

/**
 * Host contention while waiting: CPU and I/O pressure and the 1-minute load.
 * A stall in the server's synchronous SQLite commit shows up as I/O pressure.
 */
function host() {
  return { cpuSome10: pressure("cpu"), ioSome10: pressure("io"), load1: loadavg()[0] };
}

/** @param {string} path */
function endpoint(path) {
  if (path === "/v1/accounts") return "accounts";
  if (path === "/v1/devices") return "devices";
  if (/^\/v1\/enrollments\/[0-9a-f]+\/messages$/u.test(path)) return "enrollment messages";
  if (path.startsWith("/v1/enrollments")) return "enrollments";
  if (path.startsWith("/v1/pairings")) return "pairings";
  return null;
}

/** @param {Request} request */
function responseTiming(request) {
  const { requestStart, responseStart, responseEnd } = request.timing();
  return {
    responseWaitMs:
      requestStart >= 0 && responseStart >= requestStart
        ? Math.round(responseStart - requestStart)
        : undefined,
    responseBodyMs:
      responseStart >= 0 && responseEnd >= responseStart
        ? Math.round(responseEnd - responseStart)
        : undefined,
  };
}

// Persist each transition as it happens, including a request still pending when a
// wait fails. The artifact contains neither dynamic paths nor request/response data.
/**
 * @param {import("@playwright/test").Page} page
 * @param {string} directory
 */
// oxlint-disable-next-line eslint/max-lines-per-function -- Request tracking and listener cleanup share one registration lifetime.
export function observeRegistration(page, directory) {
  const file = join(directory, "registration.jsonl");
  const id = ++registration;
  let sequence = 0;
  const start = performance.now();
  const write = (event) => {
    appendFileSync(
      file,
      JSON.stringify({ worker: process.pid, registration: id, at: Date.now(), ...event }) + "\n",
    );
  };
  /** @type {Map<Request, Pending>} */
  const requests = new Map();
  /** @param {Request} request */
  const sent = (request) => {
    const kind = endpoint(new URL(request.url()).pathname);
    if (kind === null) return;
    const requestId = ++sequence;
    requests.set(request, { requestId, kind, started: performance.now() });
    write({ event: "request", requestId, kind, method: request.method() });
  };
  /** @type {(request: Request, event: string) => void} */
  const complete = (request, event) => {
    const pending = requests.get(request);
    if (pending === undefined) return;
    requests.delete(request);
    const { requestId, kind, started } = pending;
    const elapsedMs = Math.round(performance.now() - started);
    write({
      event,
      requestId,
      kind,
      status: request.existingResponse()?.status(),
      elapsedMs,
      ...responseTiming(request),
      // A slow response also records the contention right after it.
      ...(elapsedMs >= SLOW_MS ? { slow: true, host: host() } : {}),
    });
  };
  /** @param {Request} request */
  const finished = (request) => {
    complete(request, "finished");
  };
  /** @param {Request} request */
  const failed = (request) => {
    complete(request, "network failure");
  };
  // The TLS tunnel and the origin proxy run on this Node event loop: a blocked loop delays every request.
  const loop = monitorEventLoopDelay({ resolution: 20 });
  loop.enable();
  write({ event: "start", host: host() });
  page.on("request", sent);
  page.on("requestfinished", finished);
  page.on("requestfailed", failed);
  /** @param {boolean} registered */
  return (registered) => {
    page.off("request", sent);
    page.off("requestfinished", finished);
    page.off("requestfailed", failed);
    loop.disable();
    write({
      event: registered ? "registered" : "registration wait failed",
      elapsedMs: Math.round(performance.now() - start),
      eventLoopMaxMs: Math.round(loop.max / 1e6),
      host: host(),
      pending: [...requests.values()].map(({ requestId, kind, started }) => ({
        requestId,
        kind,
        waitingMs: Math.round(performance.now() - started),
      })),
    });
  };
}
