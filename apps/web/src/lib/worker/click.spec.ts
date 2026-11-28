import { expect, it, vi } from "vite-plus/test";
import { openNotificationTarget } from "./click.ts";
import { confirmUrl } from "../ui/confirm-contract.ts";
import { listenForConfirmationNavigation } from "../ui/confirm-navigation.ts";

const origin = "https://rime.example";
const path = confirmUrl("a".repeat(64), "b".repeat(64), 2000);
const data = { type: "rime.navigate", url: path };

function appWorker(scriptURL = `${origin}/service-worker.js`): ServiceWorker {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- identity and scriptURL are all the listener reads
  return { scriptURL } as ServiceWorker;
}

function browserMessages() {
  const expected = appWorker();
  const registration = { scope: `${origin}/`, active: expected };
  const controls: { controller: ServiceWorker | null } = { controller: expected };
  const messages = Object.assign(new EventTarget(), controls, {
    getRegistration: vi.fn<(url: string) => Promise<typeof registration>>(() =>
      Promise.resolve(registration),
    ),
  });
  const receive = (message: unknown, source: ServiceWorker | null = expected, trusted = true) => {
    const event = new MessageEvent("message", { data: message });
    Object.defineProperty(event, "source", { value: source });
    // This fixture supplies browser provenance for the trusted path.
    if (trusted) Object.defineProperty(event, "isTrusted", { value: true });
    messages.dispatchEvent(event);
  };
  return { messages, expected, registration, receive };
}

function clients(urls: string[], href = `${origin}/`) {
  const focused: string[] = [];
  const opened: string[] = [];
  const navigated: string[] = [];
  const browser = browserMessages();
  const assigned: string[] = [];
  const stop = listenForConfirmationNavigation(browser.messages, {
    origin,
    href,
    assign: (url) => {
      assigned.push(String(url));
    },
  });
  return {
    focused,
    opened,
    navigated,
    ...browser,
    assigned,
    stop,
    api: {
      matchAll: () =>
        Promise.resolve(
          urls.map((url) => ({
            url,
            focus: () => {
              focused.push(url);
              return Promise.resolve();
            },
            navigate: (target: string) => {
              navigated.push(target);
              return Promise.reject(new Error("navigation unavailable"));
            },
            postMessage: (message: unknown) => {
              browser.receive(message);
            },
          })),
        ),
      openWindow: (url: string) => {
        opened.push(url);
        return Promise.resolve();
      },
    },
  };
}

it("focuses the running PWA, tries navigation and sends a message that opens the confirm page", async () => {
  const env = clients(["https://other.example/", `${origin}/devices`]);
  await openNotificationTarget(env.api, origin, { url: path });
  expect(env.focused).toEqual([`${origin}/devices`]);
  expect(env.navigated).toEqual([`${origin}${path}`]);
  expect(env.assigned).toEqual([`${origin}${path}`]);
  expect(env.opened).toEqual([]);
  env.stop();
});

it("opens a new window when no same-origin window exists", async () => {
  const env = clients(["https://other.example/"]);
  await openNotificationTarget(env.api, origin, { url: path });
  expect(env.opened).toEqual([`${origin}${path}`]);
  expect(env.focused).toEqual([]);
});

it("falls back to opening a shared confirmation if finding existing windows fails", async () => {
  const env = clients([]);
  const trace = vi.fn<(event: string, count?: number) => void>();
  const matchAll = vi.fn<typeof env.api.matchAll>().mockRejectedValue(new Error("unavailable"));
  await openNotificationTarget({ ...env.api, matchAll }, origin, { url: path }, undefined, trace);
  expect(env.opened).toEqual([`${origin}${path}`]);
  expect(trace.mock.calls).toEqual([
    ["click-clients-failed"],
    ["click-clients", 0],
    ["click-open-ok"],
  ]);
  env.stop();
});

it("falls back to opening a shared confirmation when the existing client cannot navigate", async () => {
  const env = clients([`${origin}/devices`]);
  await openNotificationTarget(env.api, origin, { url: path }, undefined, () => {});
  expect(env.focused).toEqual([`${origin}/devices`]);
  expect(env.navigated).toEqual([`${origin}${path}`]);
  expect(env.opened).toEqual([`${origin}${path}`]);
  expect(env.assigned).toEqual([]);
  env.stop();
});

it("focuses the same confirmation when it is already open", async () => {
  const env = clients([`${origin}/`, `${origin}${path}`], `${origin}${path}`);
  await openNotificationTarget(env.api, origin, { url: path });
  expect(env.focused).toEqual([`${origin}${path}`]);
  expect(env.navigated).toEqual([]);
  expect(env.assigned).toEqual([]);
  expect(env.opened).toEqual([]);
});

it("returns to the confirmation even when the client's URL still matches after in-app navigation", async () => {
  const env = clients([`${origin}${path}`], `${origin}/devices`);
  await openNotificationTarget(env.api, origin, { url: path });
  expect(env.navigated).toEqual([]);
  expect(env.assigned).toEqual([`${origin}${path}`]);
});

it("opens the home page for an account update", async () => {
  const env = clients([`${origin}/devices`]);
  await openNotificationTarget(env.api, origin, { url: "/" });
  expect(env.opened).toEqual([`${origin}/`]);
  expect(env.navigated).toEqual([]);
});

it("only accepts the active worker of the app's root registration in an uncontrolled window", async () => {
  const env = clients([]);
  env.messages.controller = null;
  env.receive(data, appWorker());
  env.receive(data, env.expected);
  await vi.waitFor(() => {
    expect(env.assigned).toEqual([`${origin}${path}`]);
  });
  expect(env.messages.getRegistration).toHaveBeenCalledWith(`${origin}/`);
});

it("rejects unknown, other and synthetic senders while controlled", async () => {
  const env = clients([]);
  env.receive(data, null);
  env.receive(data, appWorker());
  env.receive(data, env.expected, false);
  await Promise.resolve();
  expect(env.assigned).toEqual([]);
  expect(env.messages.getRegistration).not.toHaveBeenCalled();
});

it("rejects a worker outside the expected app scope or script", async () => {
  const env = clients([]);
  env.messages.controller = null;
  env.registration.scope = `${origin}/other/`;
  env.receive(data);
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
  env.messages.controller = appWorker(`${origin}/other.js`);
  env.receive(data, env.messages.controller);
  await Promise.resolve();
  expect(env.assigned).toEqual([]);
});

it.each([
  `/\\evil.example${path}`,
  `/\t/evil.example${path}`,
  `https://evil.example${path}`,
  "/devices",
  "/confirm",
  "/diagnostics?tap=1",
])("rejects an unsafe or incomplete notification link %j on both sides", async (url) => {
  const env = clients([`${origin}/`]);
  await openNotificationTarget(env.api, origin, { url });
  env.receive({ type: "rime.navigate", url });
  await Promise.resolve();
  expect(env.focused).toEqual([]);
  expect(env.opened).toEqual([]);
  expect(env.navigated).toEqual([]);
  expect(env.assigned).toEqual([]);
});
