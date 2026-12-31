/// <reference lib="webworker" />
/**
 * t569: Rime started, or a notice opened as a new document, while its web files cannot be reached (docs/architecture.md
 * 5.2). The worker asks the network once. If that fails, or gives no answer within `LIMIT_MS`, it answers with a page of
 * its own that loads the same address anew once the server answers. The same page takes the place of a 5xx: Rime's hosts
 * send no HTML with one, so it is the page of something in front of them (t578). Every other answer passes unchanged, and
 * no HTML of Rime is kept (docs/server-storage.md).
 *
 * Every start of Rime passes through this file, so it imports nothing, reads no storage and runs before the rest of the
 * worker. Its page is made before `respondWith`: a fault in that leaves the answer to the network.
 */
declare const self: ServiceWorkerGlobalScope;

declare global {
  /** Not in the types of TypeScript yet. */
  interface ExtendableEvent {
    addRoutes?: (rule: object) => Promise<void>;
  }
}

const LIMIT_MS = 20_000;

/**
 * The words are those of the error page inside the app (`routes/+error.svelte`). A constant but for the nonce. It asks
 * for `version.json` first, so that a server that answers errors causes no load. When HTML fails although that file
 * arrives, the timers load anew only once in five minutes, and meanwhile their steps stay at 60 s at most, so that the next load
 * is not late. The time of the last one is the one value the page stores.
 *
 * A tap on a notice reaches the open window as a message of the worker (`lib/worker/click.ts`), and the worker counts it as
 * delivered. So the page takes the address of that request as its own: every later load, also of the user, opens it, and
 * the last tap wins. `REQUEST` is the form that `confirmUrl` writes.
 */
// oxlint-disable-next-line eslint/max-lines-per-function -- the text of one document
const page = (nonce: string): string => `<!doctype html>
<html lang="ja"><head><meta charset="utf-8"><title>Rime につながりません | Rime</title>
<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="text-scale" content="scale">
<meta name="theme-color" content="#0B1530"><style nonce="${nonce}">
:root{color-scheme:dark;background:#0b1530;color:#e8edf8;font-family:system-ui,-apple-system,"Hiragino Sans","Noto Sans JP",sans-serif;line-height:1.65;-webkit-text-size-adjust:100%}
body{margin:0;font-size:15px;overflow-wrap:anywhere}main{max-width:44rem;margin:0 auto;padding:.9rem 1rem 1.5rem}
h1{font-size:1.4rem;line-height:1.35;margin:.3rem 0 .4rem}p{margin:0 0 .65rem}[role=status]{color:#a6b2d0;font-size:.85rem;margin-top:.65rem}
button{font:inherit;font-weight:700;min-height:2.9rem;margin-top:.1rem;padding:.6rem 1.1rem;border:0;border-radius:14px;background:linear-gradient(135deg,#bfeaff,#8fb4ff);color:#0b1530}
</style></head><body><main id="rime-offline"><h1>Rime につながりません</h1>
<p role="alert">この端末の通信か、サーバーのどちらかに問題があります。つながると、この画面を自動で読み込み直します。</p>
<button type="button">もう一度読み込む</button><p role="status"></p></main>
<script nonce="${nonce}">
const MARK = "rime.offline-reload", WAITS = [3, 10, 30, 60, 120, 300];
const REQUEST = /^[/]confirm[?]account=[0-9a-f]{64}&job=[0-9a-f]{64}&deadline=([0-9]+)$/;
const status = document.querySelector("[role=status]");
let step = 0, last = -Infinity, asking = false, leaving = false, timer;
const rested = () => {
  try { return Math.abs(Date.now() - Number(sessionStorage.getItem(MARK))) > 300000; } catch { return false; }
};
const load = () => {
  leaving = true;
  location.reload();
};
const attempt = async (timed) => {
  if (asking || document.hidden || performance.now() - last < 3000 || (timed && !rested())) return;
  asking = true;
  last = performance.now();
  try {
    const answer = await fetch("/_app/version.json", { cache: "no-store", redirect: "error", signal: AbortSignal.timeout(10000) });
    if (answer.ok) {
      try { sessionStorage.setItem(MARK, String(Date.now())); } catch {}
      load();
    }
  } catch {}
  asking = false;
};
const wait = () => {
  clearTimeout(timer);
  step = Math.min(step, rested() ? WAITS.length - 1 : 3);
  timer = setTimeout(() => void attempt(true).then(wait), WAITS[step++] * 1000);
};
const again = () => {
  if (document.hidden) return;
  step = 0;
  wait();
  void attempt(false);
};
addEventListener("online", again);
document.addEventListener("visibilitychange", again);
document.querySelector("button").addEventListener("click", () => {
  status.textContent = "確かめています…";
  load();
});
if (performance.getEntriesByType("navigation")[0]?.type === "reload") status.textContent = "まだつながりません。";
wait();
const { serviceWorker } = navigator;
serviceWorker.addEventListener("message", ({ isTrusted, source, data }) => {
  if (!isTrusted || source === null || source !== serviceWorker.controller) return;
  if (data?.type !== "rime.navigate" || typeof data.url !== "string") return;
  const deadline = Number(REQUEST.exec(data.url)?.[1]);
  if (!Number.isSafeInteger(deadline) || deadline <= 0) return;
  history.replaceState(null, "", data.url);
  try { sessionStorage.removeItem(MARK); } catch {}
  // A load that is under way still goes to the address before.
  if (leaving) load(); else again();
});
</script></body></html>`;

function builtIn(): Response {
  const nonce = crypto.randomUUID();
  return new Response(page(nonce), {
    status: 503,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    },
  });
}

/** `preloaded`: the browser asked already, beside the start of the worker. Its failure is the answer of the network. */
async function answer(
  request: Request,
  preloaded: Promise<unknown>,
  instead: Response,
): Promise<Response> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<Response>((resolve) => {
    timer = setTimeout(resolve, LIMIT_MS, instead);
  });
  try {
    const response = await Promise.race([
      preloaded.then((early) => (early instanceof Response ? early : fetch(request))),
      limit,
    ]);
    if (response === instead || response.status < 500) return response;
    // Without this WebKit asks for the document once more. Nobody waits for it.
    void response.body?.cancel().catch(() => {});
    // With the status of that answer, for whoever looks for the cause.
    return new Response(instead.body, { status: response.status, headers: instead.headers });
  } catch {
    return instead;
  } finally {
    clearTimeout(timer);
  }
}

self.addEventListener("fetch", (event) => {
  try {
    const { request } = event;
    if (request.mode !== "navigate" || request.method !== "GET") return;
    event.respondWith(answer(request, Promise.resolve(event.preloadResponse), builtIn()));
  } catch {
    // Without `respondWith` the network answers, as without this file.
  }
});

/** Nothing waits for this: a browser that never settles it must not hold up the installation of the worker. */
async function optional(work: () => Promise<unknown> | undefined): Promise<void> {
  try {
    await work();
  } catch {
    // The browser does not have it: every request passes through the worker, or navigations wait for its start.
  }
}

self.addEventListener("install", (event) => {
  // Requests of an open page go straight to the network. Else they wait for a worker that computes, although the
  // listener above leaves them alone.
  void optional(() =>
    event.addRoutes?.({
      condition: { not: { requestMode: "navigate" } },
      source: "network",
    }),
  );
});
self.addEventListener("activate", () => {
  void optional(() => self.registration.navigationPreload.enable());
});
