/* oxlint-disable eslint/no-promise-executor-return, typescript/strict-void-return, typescript/no-base-to-string -- 試験: 失敗した項目名の表示・条件つきの検査・ループの中の待ち・fetch の差し替え */
/* oxlint-disable eslint/max-lines-per-function -- 試験: ページのグローバルの差し替えと、封筒の検査 */
import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import { CONFIRM_NAVIGATION } from "../ui/confirm-contract.ts";
import { startPageObserver } from "./page.ts";

const DSN = "https://publickey@sentry.example.invalid/7";
const SECRET = "nsec1canarypagesecret0001xxxxxxxxxxxxxxx";

type Listener = (event: unknown) => void;
const windowListeners = new Map<string, Listener>();
const workerListeners = new Map<string, Listener>();
let posts: string[] = [];
let fetched: string[] = [];

function install(enabled: boolean, config: Response): void {
  windowListeners.clear();
  workerListeners.clear();
  posts = [];
  fetched = [];
  vi.stubGlobal("RIME_OBS_BUILD", enabled);
  vi.stubGlobal("RIME_OBS_DSN", DSN);
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  vi.stubGlobal(
    "addEventListener",
    (type: string, listener: Listener) => void windowListeners.set(type, listener),
  );
  vi.stubGlobal("removeEventListener", (type: string) => void windowListeners.delete(type));
  vi.stubGlobal("document", {
    visibilityState: "visible",
    addEventListener: () => {},
    removeEventListener: () => {},
  });
  vi.stubGlobal("navigator", {
    serviceWorker: {
      controller: {},
      addEventListener: (type: string, listener: Listener) =>
        void workerListeners.set(type, listener),
      removeEventListener: () => {},
    },
  });
  vi.stubGlobal("fetch", (input: unknown, init?: RequestInit) => {
    fetched.push(String(input));
    if (String(input) === "/rime-obs.json") return Promise.resolve(config.clone());
    posts.push(String(init?.body ?? ""));
    return Promise.resolve(new Response("{}", { status: 200 }));
  });
}

async function settle(): Promise<void> {
  await vi.waitFor(() => {
    expect(fetched.length).toBeGreaterThan(0);
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("page observer", () => {
  test("the default build does nothing: no listeners, no requests", async () => {
    install(false, new Response('{"enabled":true}'));
    const observer = startPageObserver();
    observer.route("/confirm");
    observer.stop();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fetched).toEqual([]);
    expect(windowListeners.size).toBe(0);
    expect(workerListeners.size).toBe(0);
  });

  test("an observability build with the runtime config off sends nothing", async () => {
    install(true, new Response('{"enabled":false}'));
    const observer = startPageObserver();
    windowListeners.get("error")?.({ error: new Error(SECRET) });
    await settle();
    observer.route("/confirm");
    expect(fetched).toEqual(["/rime-obs.json"]);
    observer.stop();
  });

  test("reports start, a navigation to /confirm after the click message, and errors by type", async () => {
    install(true, new Response('{"enabled":true,"environment":"iphone"}'));
    let clock = 0;
    const observer = startPageObserver(() => clock);
    await settle();
    clock = 500;
    workerListeners.get("message")?.({
      data: { type: CONFIRM_NAVIGATION, url: `/confirm?job=${SECRET}` },
    });
    clock = 650;
    observer.route("/confirm");
    observer.route("/devices");
    windowListeners.get("error")?.({
      error: Object.assign(new RangeError(SECRET), { code: SECRET }),
    });
    windowListeners.get("unhandledrejection")?.({ reason: new TypeError(SECRET) });
    observer.stop();
    await vi.waitFor(() => {
      expect(posts.join("\n")).toContain("page.error");
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const body = posts.join("\n");
    expect(body).toContain("page.start");
    expect(body).toContain("page.confirm_shown");
    expect(body).toContain('"via_message":"true"');
    expect(body).toContain('"since_message_ms":150');
    expect(body).toContain("RangeError");
    expect(body).toContain("TypeError");
    expect(body).toContain('"ctx":"page"');
    expect(body).toContain('"environment":"iphone"');
    expect(body).not.toContain(SECRET);
    expect(body).not.toContain("canarypagesecret");
    expect(body.match(/"message":"page\.confirm_shown"/gu)).toHaveLength(1);
  });

  test("a /confirm navigation without a click message is not tied to a notification", async () => {
    install(true, new Response('{"enabled":true}'));
    const observer = startPageObserver(() => 0);
    await settle();
    observer.route("/confirm");
    observer.stop();
    await vi.waitFor(() => {
      expect(posts.join("\n")).toContain("page.confirm_shown");
    });
    expect(posts.join("\n")).toContain('"via_message":"false"');
    expect(posts.join("\n")).not.toContain("since_message_ms");
  });
});
