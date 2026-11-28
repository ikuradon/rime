// oxlint-disable eslint/max-lines -- exercise the worker and page sides with the same browser fixture
import { afterEach, expect, it, vi } from "vite-plus/test";
import { openNotificationTarget, type ClientsLike } from "./click.ts";
import { CONFIRM_ROUTE, confirmUrl } from "../ui/confirm-contract.ts";
import { listenForConfirmationNavigation } from "../ui/confirm-navigation.ts";
import { currentConfirmationRoute } from "./confirmation-window.ts";

const origin = "https://rime.example";
const account = "a".repeat(64);
const job = "b".repeat(64);
const path = confirmUrl(account, job, 2000);
const data = { type: "rime.navigate", url: path };
const sharedClick = { shared: true, localTrace: () => {} };
// oxlint-disable-next-line unicorn/no-useless-undefined -- The mock deliberately returns an unknown route.
const unknownRoute = () => Promise.resolve(undefined);

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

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
  const receive = (
    message: unknown,
    source: ServiceWorker | null = expected,
    trusted = true,
    ports: MessagePort[] = [],
  ) => {
    const event = new MessageEvent("message", { data: message, ports });
    Object.defineProperty(event, "source", { value: source });
    // This fixture supplies browser provenance for the trusted path.
    if (trusted) Object.defineProperty(event, "isTrusted", { value: true });
    messages.dispatchEvent(event);
  };
  return { messages, expected, registration, receive };
}

// oxlint-disable-next-line eslint/max-lines-per-function -- a browser fixture with controllable failures
function clients(
  urls: string[],
  href = `${origin}/`,
  { focusFails = false, navigateWorks = false, messageFails = false, shared = false } = {},
) {
  const focused: string[] = [];
  const opened: string[] = [];
  const navigated: string[] = [];
  const browser = browserMessages();
  const assigned: string[] = [];
  const stop = listenForConfirmationNavigation(
    browser.messages,
    {
      origin,
      href,
      assign: (url) => {
        assigned.push(String(url));
      },
    },
    { shared },
  );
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
          urls.map((url) => {
            const client: Awaited<ReturnType<ClientsLike["matchAll"]>>[number] = {
              id: url,
              url,
              focus: () => {
                focused.push(url);
                return focusFails
                  ? Promise.reject(new Error("focus unavailable"))
                  : Promise.resolve();
              },
              navigate: (target: string) => {
                navigated.push(target);
                return navigateWorks
                  ? Promise.resolve({ ...client, url: target })
                  : Promise.reject(new Error("navigation unavailable"));
              },
              postMessage: (message: unknown) => {
                if (messageFails) throw new Error("message unavailable");
                browser.receive(message);
              },
            };
            return client;
          }),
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
  await openNotificationTarget({ ...env.api, matchAll }, origin, { url: path }, undefined, {
    shared: true,
    localTrace: trace,
  });
  expect(env.opened).toEqual([`${origin}${path}`]);
  expect(trace.mock.calls).toEqual([
    ["click-clients-failed"],
    ["click-clients", 0],
    ["click-open-ok"],
  ]);
  env.stop();
});

it("keeps the focused shared window even when the navigation hint fails", async () => {
  const env = clients([`${origin}/devices`], undefined, { messageFails: true });
  await openNotificationTarget(env.api, origin, { url: path }, undefined, sharedClick);
  expect(env.focused).toEqual([`${origin}/devices`]);
  expect(env.navigated).toEqual([]);
  expect(env.opened).toEqual([]);
  expect(env.assigned).toEqual([]);
  env.stop();
});

it("lets the shared page navigate after focus", async () => {
  const env = clients([`${origin}/devices`]);
  await openNotificationTarget(env.api, origin, { url: path }, undefined, sharedClick);
  expect(env.navigated).toEqual([]);
  expect(env.assigned).toEqual([`${origin}${path}`]);
  expect(env.opened).toEqual([]);
  env.stop();
});

it("reuses a shared client when focus fails but navigation succeeds", async () => {
  const env = clients([`${origin}/devices`], undefined, {
    focusFails: true,
    navigateWorks: true,
    messageFails: true,
  });
  const trace = vi.fn<(event: string) => void>();
  await openNotificationTarget(env.api, origin, { url: path }, trace, sharedClick);
  expect(env.navigated).toEqual([`${origin}${path}`]);
  expect(env.opened).toEqual([]);
  expect(trace).toHaveBeenCalledWith("click-focus-failed");
  expect(trace).toHaveBeenLastCalledWith("click-done");
  env.stop();
});

it.each([path, "/"])(
  "reuses a shared client already at %s even when focus fails",
  async (target) => {
    const href = `${origin}${target}`;
    const env = clients([href], href, { focusFails: true, messageFails: true });
    await openNotificationTarget(env.api, origin, { url: target }, undefined, sharedClick);
    expect(env.focused).toEqual([href]);
    expect(env.navigated).toEqual([]);
    expect(env.opened).toEqual([]);
    env.stop();
  },
);

it.each([false, true])(
  "reuses the same shared job with a newer deadline even if delivering the hint fails (%s)",
  async (messageFails) => {
    const current = `https://RIME.EXAMPLE:443/confirm?deadline=3000&job=${job}&account=${account}#form`;
    const env = clients([`${origin}/devices`, current], current, { shared: true, messageFails });
    await openNotificationTarget(env.api, origin, { url: path }, undefined, sharedClick);
    expect(env.focused).toEqual([current]);
    expect(env.navigated).toEqual([]);
    expect(env.assigned).toEqual([]);
    expect(env.opened).toEqual([]);
    env.stop();
  },
);

it("reuses the window whose current route opened a shared confirmation with goto", async () => {
  const current = `${origin}${confirmUrl(account, job, 3000)}`;
  const env = clients([`${origin}/devices`, `${origin}/`], current, { shared: true });
  const routes = new Map([
    [`${origin}/devices`, `${origin}/devices`],
    [`${origin}/`, current],
  ]);
  await openNotificationTarget(env.api, origin, { url: path }, undefined, {
    ...sharedClick,
    currentRoute: (window) => Promise.resolve(routes.get(window.url)),
  });
  expect(env.focused).toEqual([`${origin}/`]);
  expect(env.navigated).toEqual([]);
  expect(env.assigned).toEqual([]);
  expect(env.opened).toEqual([]);
  env.stop();
});

it("lets the page return after it left the requested shared job via an in-app route", async () => {
  const loaded = `${origin}${path}`;
  const current = `${origin}/devices`;
  const env = clients([loaded], current, { shared: true });
  await openNotificationTarget(env.api, origin, { url: path }, undefined, {
    ...sharedClick,
    currentRoute: () => Promise.resolve(current),
  });
  expect(env.navigated).toEqual([]);
  expect(env.assigned).toEqual([loaded]);
  env.stop();
});

it.each([
  { href: `${origin}${confirmUrl(account, job, 3000)}`, assigned: [] },
  { href: `${origin}/devices`, assigned: [`${origin}${path}`] },
])("lets the page decide after a real route timeout at $href", async ({ href, assigned }) => {
  vi.useFakeTimers();
  const env = clients([`${origin}/`], href, { shared: true, navigateWorks: true });
  const broadcast = vi.fn<() => Promise<boolean>>(() => Promise.resolve(false));
  const click = openNotificationTarget(env.api, origin, { url: path }, undefined, {
    ...sharedClick,
    currentRoute: currentConfirmationRoute,
    broadcast,
  });
  await vi.advanceTimersByTimeAsync(250);
  await click;
  expect(env.focused).toEqual([`${origin}/`]);
  expect(env.navigated).toEqual([]);
  expect(env.opened).toEqual([]);
  expect(env.assigned).toEqual(assigned);
  expect(broadcast).toHaveBeenCalledExactlyOnceWith(`${origin}/`, expect.objectContaining(data));
  env.stop();
});

it("prefers a confirmed match to a stale matching document URL from a timed-out window", async () => {
  const current = `${origin}${confirmUrl(account, job, 3000)}`;
  const env = clients([`${origin}${path}`, `${origin}/devices`], current, { shared: true });
  const lookup = vi
    .fn<() => Promise<string | undefined>>()
    .mockImplementationOnce(unknownRoute)
    .mockResolvedValueOnce(current);
  await openNotificationTarget(env.api, origin, { url: path }, undefined, {
    ...sharedClick,
    currentRoute: lookup,
  });
  expect(env.focused).toEqual([`${origin}/devices`]);
  expect(env.navigated).toEqual([]);
  expect(env.opened).toEqual([]);
  env.stop();
});

it("uses a stale matching document only to select a window after the route lookup fails", async () => {
  const env = clients([`${origin}/devices`, `${origin}${path}`], `${origin}/devices`, {
    shared: true,
  });
  await openNotificationTarget(env.api, origin, { url: path }, undefined, {
    ...sharedClick,
    currentRoute: () => Promise.reject(new Error("lookup failed")),
  });
  expect(env.focused).toEqual([`${origin}${path}`]);
  expect(env.assigned).toEqual([`${origin}${path}`]);
  expect(env.navigated).toEqual([]);
  expect(env.opened).toEqual([]);
  env.stop();
});

it.each([
  { heard: false, expected: [`${origin}${path}`] },
  { heard: true, expected: [] },
])(
  "falls back only when focus and both hints fail (broadcast received: $heard)",
  async ({ heard, expected }) => {
    const env = clients([`${origin}/devices`], undefined, {
      focusFails: true,
      messageFails: true,
      shared: true,
    });
    await openNotificationTarget(env.api, origin, { url: path }, undefined, {
      ...sharedClick,
      currentRoute: unknownRoute,
      broadcast: () => Promise.resolve(heard),
    });
    expect(env.navigated).toEqual(expected);
    expect(env.opened).toEqual(expected);
    env.stop();
  },
);

it.each([
  { href: `${origin}${path}#form`, reply: `${origin}${path}` },
  { href: `${origin}/devices?extra=private`, reply: `${origin}/` },
])("answers the app worker with the safe current route at $href", async ({ href, reply }) => {
  const env = clients([], href, { shared: true });
  const channel = new MessageChannel();
  const response = Promise.withResolvers<unknown>();
  channel.port1.addEventListener(
    "message",
    (event: MessageEvent<unknown>) => {
      response.resolve(event.data);
    },
    { once: true },
  );
  channel.port1.start();
  try {
    env.receive({ type: CONFIRM_ROUTE }, env.expected, true, [channel.port2]);
    expect(await response.promise).toBe(reply);
  } finally {
    channel.port1.close();
    env.stop();
  }
});

it.each([
  { scenario: "an untrusted event", sender: (worker: ServiceWorker) => worker, trusted: false },
  { scenario: "another worker", sender: () => appWorker(), trusted: true },
])("ignores a route query from $scenario", async ({ sender, trusted }) => {
  const env = clients([], `${origin}${path}`, { shared: true });
  const { port1, port2 } = new MessageChannel();
  const post = vi.spyOn(port2, "postMessage");
  env.receive({ type: CONFIRM_ROUTE }, sender(env.expected), trusted, [port2]);
  await Promise.resolve();
  expect(post).not.toHaveBeenCalled();
  env.stop();
  port1.close();
  port2.close();
});

it("ignores a route query if the listener stops while authenticating the worker", async () => {
  const env = clients([], `${origin}${path}`, { shared: true });
  const { port1, port2 } = new MessageChannel();
  const post = vi.spyOn(port2, "postMessage");
  const lookup = Promise.withResolvers<typeof env.registration>();
  env.messages.controller = null;
  env.messages.getRegistration.mockReturnValue(lookup.promise);
  env.receive({ type: CONFIRM_ROUTE }, env.expected, true, [port2]);
  env.stop();
  lookup.resolve(env.registration);
  await lookup.promise;
  await Promise.resolve();
  expect(post).not.toHaveBeenCalled();
  port1.close();
});

it("applies a shared navigation attempt once even when the page receives it twice", async () => {
  const env = clients([], `${origin}/devices`, { shared: true });
  const hint = { ...data, attempt: "tap" };
  env.receive(hint);
  env.receive(hint);
  await Promise.resolve();
  expect(env.assigned).toEqual([`${origin}${path}`]);
  env.stop();
});

it.each([confirmUrl("c".repeat(64), job, 3000), confirmUrl(account, "c".repeat(64), 3000)])(
  "lets a shared page displaying another account or job navigate (%s)",
  async (current) => {
    const href = `${origin}${current}`;
    const env = clients([href], href, { shared: true });
    await openNotificationTarget(env.api, origin, { url: path }, undefined, sharedClick);
    expect(env.navigated).toEqual([]);
    expect(env.assigned).toEqual([`${origin}${path}`]);
    expect(env.opened).toEqual([]);
    env.stop();
  },
);

it("legacy keeps using the full URL to match an existing confirmation", async () => {
  const current = `${origin}${confirmUrl(account, job, 3000)}`;
  const env = clients([current], current);
  await openNotificationTarget(env.api, origin, { url: path });
  expect(env.navigated).toEqual([`${origin}${path}`]);
  expect(env.assigned).toEqual([`${origin}${path}`]);
  env.stop();
});

it("allows only the fixed probe target in a probe build on both sides", async () => {
  vi.stubGlobal("RIME_NOTIFICATION_PROBE", true);
  const env = clients([`${origin}/diagnostics`]);
  const url = "/diagnostics?tap=1";
  await openNotificationTarget(env.api, origin, { url: `${url}&extra=1` });
  await openNotificationTarget(env.api, origin, { url });
  expect(env.navigated).toEqual([`${origin}${url}`]);
  expect(env.assigned).toEqual([`${origin}${url}`]);
  expect(env.opened).toEqual([]);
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
