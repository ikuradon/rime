// oxlint-disable eslint/max-lines -- exercise the worker and page sides with the same browser fixture
import { afterEach, expect, it, vi } from "vite-plus/test";
import { openNotificationTarget, type ClientsLike } from "./click.ts";
import { CONFIRM_ROUTE, CONFIRM_WAKE, confirmUrl } from "../ui/confirm-contract.ts";
import { listenForConfirmationNavigation } from "../ui/confirm-navigation.ts";
import { currentConfirmationRoute } from "./confirmation-window.ts";

const origin = "https://rime.example";
const account = "a".repeat(64);
const job = "b".repeat(64);
const path = confirmUrl(account, job, 2000);
const anchor = origin + "/#approve&" + path.slice("/confirm?".length);
const data = { type: "rime.navigate", url: path };
const sharedClick = { shared: true, localTrace: () => {} };
const stamped = (href: string, revision = 0) =>
  `${href}#rime-route=00000000-0000-4000-8000-000000000000:${revision}`;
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
  {
    focusFails = false,
    navigateWorks = false,
    messageFails = false,
    shared = false,
    pendingLanding,
  }: {
    focusFails?: boolean;
    navigateWorks?: boolean;
    messageFails?: boolean;
    shared?: boolean;
    pendingLanding?: () => URL | undefined;
  } = {},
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
    { shared, ...(pendingLanding === undefined ? {} : { pendingLanding }) },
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

it.each([false, true])(
  "focuses a client at the matching approval fragment (shared: %s)",
  async (shared) => {
    const env = clients([`${origin}/devices`, anchor], anchor, { shared });
    const trace = vi.fn<(event: string) => void>();
    try {
      await openNotificationTarget(env.api, origin, { url: path }, trace, {
        shared,
        currentRoute: () => Promise.resolve(stamped(`${origin}/`)),
      });
      expect(env.focused).toEqual([anchor]);
      expect(trace).toHaveBeenCalledWith("click-message");
      expect(env.navigated).toEqual([]);
      expect(env.opened).toEqual([]);
    } finally {
      env.stop();
    }
  },
);

it.each([
  [true, "landing"],
  [false, "other"],
] as const)(
  "uses the protocol's deadline comparison when the fragment route does not reply (shared: %s)",
  async (shared, chosen) => {
    const other = origin + "/devices";
    const landing = anchor.replace("deadline=2000", "deadline=2001");
    const windows = { other, landing };
    const env = clients([other, landing], landing, { shared });
    try {
      await openNotificationTarget(env.api, origin, { url: path }, undefined, {
        shared,
        currentRoute: unknownRoute,
      });
      expect(env.focused).toEqual([windows[chosen]]);
    } finally {
      env.stop();
    }
  },
);

it("a pairing notice opens the client sheet, and nothing else on that page", async () => {
  const client = "/clients?sheet=client&c=" + "c".repeat(16);
  const env = clients([`${origin}/devices`], undefined, { shared: true });
  await openNotificationTarget(env.api, origin, { url: client }, undefined, sharedClick);
  expect(env.navigated).toEqual([origin + client]);
  expect(env.assigned).toEqual([origin + client]);
  await openNotificationTarget(env.api, origin, { url: "/clients?sheet=connect" });
  expect(env.navigated).toHaveLength(1);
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
  await openNotificationTarget(env.api, origin, { url: path }, trace, {
    ...sharedClick,
    currentRoute: () => Promise.resolve(stamped(`${origin}/devices`)),
  });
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
    [`${origin}/devices`, stamped(`${origin}/devices`)],
    [`${origin}/`, stamped(current)],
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
    currentRoute: () => Promise.resolve(stamped(current)),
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
    .mockResolvedValueOnce(stamped(current));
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
  { heard: false, status: "click-failed" },
  { heard: true, status: "click-done" },
])(
  "preserves the document after a route timeout and failed focus and direct hint (broadcast received: $heard)",
  async ({ heard, status }) => {
    vi.useFakeTimers();
    const env = clients([`${origin}/`], `${origin}${confirmUrl(account, job, 3000)}`, {
      focusFails: true,
      messageFails: true,
      navigateWorks: true,
      shared: true,
    });
    const trace = vi.fn<(event: string) => void>();
    const localTrace = vi.fn<(event: string) => void>();
    const broadcast = vi.fn<() => Promise<boolean>>(() => Promise.resolve(heard));
    const click = openNotificationTarget(env.api, origin, { url: path }, trace, {
      ...sharedClick,
      localTrace,
      currentRoute: currentConfirmationRoute,
      broadcast,
    });
    await vi.advanceTimersByTimeAsync(250);
    await click;
    expect(env.navigated).toEqual([]);
    expect(env.opened).toEqual([]);
    expect(env.assigned).toEqual([]);
    expect(trace).toHaveBeenCalledWith("click-focus-failed");
    expect(localTrace).toHaveBeenCalledWith("click-message-failed");
    expect(broadcast).toHaveBeenCalledOnce();
    expect(trace).toHaveBeenLastCalledWith(status);
    env.stop();
  },
);

it("keeps a known other window and records completion only after the fallback navigation", async () => {
  const href = `${origin}/diagnostics`;
  const env = clients([`${origin}/`], href, { messageFails: true, shared: true });
  const [client] = await env.api.matchAll();
  // oxlint-disable-next-line vitest/no-conditional-in-test -- The fixture must provide the selected client.
  if (client === undefined) throw new Error("missing test window");
  const started = Promise.withResolvers<string>();
  const moved = Promise.withResolvers<typeof client | null>();
  const trace = vi.fn<(event: string) => void>();
  const currentRoute = vi.fn<() => Promise<string>>(() => Promise.resolve(stamped(href)));
  const click = openNotificationTarget(
    {
      ...env.api,
      matchAll: () =>
        Promise.resolve([
          {
            ...client,
            navigate: (target) => {
              started.resolve(target);
              return moved.promise;
            },
          },
        ]),
    },
    origin,
    { url: path },
    trace,
    {
      ...sharedClick,
      currentRoute,
      broadcast: () => Promise.reject(new Error("broadcast unavailable")),
    },
  );
  await expect(started.promise).resolves.toBe(`${origin}${path}`);
  expect(env.focused).toEqual([`${origin}/`]);
  expect(currentRoute).toHaveBeenCalledTimes(2);
  expect(trace).not.toHaveBeenCalledWith("click-done");
  moved.resolve(client);
  await click;
  expect(trace).toHaveBeenLastCalledWith("click-done");
  expect(env.opened).toEqual([]);
  env.stop();
});

it.each([
  { second: () => Promise.resolve(stamped(`${origin}${confirmUrl(account, job, 3000)}`)) },
  { second: () => Promise.resolve(stamped(`${origin}/devices`)) },
  { second: () => Promise.resolve(stamped(`${origin}/`, 1)) },
  { second: unknownRoute },
])(
  "keeps the document if the fallback's route check changes or is unanswered (%#)",
  async ({ second }) => {
    const href = `${origin}/diagnostics`;
    const env = clients([`${origin}/`], href, { messageFails: true, shared: true });
    const trace = vi.fn<(event: string) => void>();
    const currentRoute = vi
      .fn<() => Promise<string | undefined>>()
      .mockResolvedValueOnce(stamped(`${origin}/`))
      .mockImplementationOnce(second);
    await openNotificationTarget(env.api, origin, { url: path }, trace, {
      ...sharedClick,
      currentRoute,
      broadcast: () => Promise.resolve(false),
    });
    expect(currentRoute).toHaveBeenCalledTimes(2);
    expect(env.navigated).toEqual([]);
    expect(env.opened).toEqual([]);
    expect(trace).toHaveBeenLastCalledWith("click-failed");
    env.stop();
  },
);

it("treats an old unversioned route reply as unknown", async () => {
  const env = clients([`${origin}/`], `${origin}/diagnostics`, {
    messageFails: true,
    navigateWorks: true,
    shared: true,
  });
  const trace = vi.fn<(event: string) => void>();
  const currentRoute = vi.fn<() => Promise<string>>(() => Promise.resolve(`${origin}/`));
  await openNotificationTarget(env.api, origin, { url: path }, trace, {
    ...sharedClick,
    currentRoute,
  });
  expect(currentRoute).toHaveBeenCalledOnce();
  expect(env.navigated).toEqual([]);
  expect(env.opened).toEqual([]);
  expect(trace).toHaveBeenLastCalledWith("click-failed");
  env.stop();
});

it("coalesces two taps for the same window and job while the first fallback is in flight", async () => {
  const env = clients([`${origin}/`], `${origin}/diagnostics`, {
    messageFails: true,
    shared: true,
  });
  const [client] = await env.api.matchAll();
  // oxlint-disable-next-line vitest/no-conditional-in-test -- The fixture must provide the selected client.
  if (client === undefined) throw new Error("missing test window");
  const moved = Promise.withResolvers<NonNullable<typeof client>>();
  const navigate = vi.fn<(url: string) => Promise<NonNullable<typeof client>>>(() => moved.promise);
  const windows = { ...env.api, matchAll: () => Promise.resolve([{ ...client, navigate }]) };
  const options = {
    ...sharedClick,
    currentRoute: vi.fn<() => Promise<string>>(() => Promise.resolve(stamped(`${origin}/`))),
  };
  const first = openNotificationTarget(windows, origin, { url: path }, undefined, options);
  await vi.waitFor(() => {
    expect(navigate).toHaveBeenCalledExactlyOnceWith(`${origin}${path}`);
  });
  const second = openNotificationTarget(
    windows,
    origin,
    { url: confirmUrl(account, job, 2500) },
    undefined,
    options,
  );
  await vi.waitFor(() => {
    expect(options.currentRoute).toHaveBeenCalledTimes(3);
  });
  moved.resolve(client);
  await Promise.all([first, second]);
  expect(navigate).toHaveBeenCalledExactlyOnceWith(`${origin}${path}`);
  expect(env.opened).toEqual([]);
  env.stop();
});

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
    const answered = await response.promise;
    expect(answered).toEqual(expect.stringMatching(/#rime-route=[0-9a-f-]{36}:0$/u));
    expect(String(answered).split("#")[0]).toBe(reply);
  } finally {
    channel.port1.close();
    env.stop();
  }
});

it.each([
  {
    stage: "before consuming the fragment",
    href: anchor,
    pendingLanding: vi.fn<() => URL | undefined>(),
  },
  {
    stage: "after consuming the fragment",
    href: `${origin}/`,
    pendingLanding: () => new URL(path, origin),
  },
])("reuses the landing for a late click $stage", async ({ href, pendingLanding }) => {
  const env = clients([], href, { shared: true, pendingLanding });
  try {
    const route = await currentConfirmationRoute({
      postMessage(message, transfer) {
        env.receive(
          message,
          env.expected,
          true,
          transfer.filter((item) => item instanceof MessagePort),
        );
      },
    });
    expect(route?.split("#")[0]).toBe(origin + path);

    env.receive({ ...data, attempt: "tap" });
    await Promise.resolve();
    expect(env.assigned).toEqual([]);

    const other = confirmUrl(account, "c".repeat(64), 2000);
    env.receive({ ...data, url: other, attempt: "other-tap" });
    await Promise.resolve();
    expect(env.assigned).toEqual([origin + other]);
  } finally {
    env.stop();
  }
});

it("increments the route revision for each history move, including a return to the original screen", async () => {
  const location = {
    origin,
    href: `${origin}/diagnostics`,
    assign: vi.fn<(url: string) => void>(),
  };
  const windowEvents = new EventTarget();
  const pushState = (_data: unknown, _unused: string, url: string): void => {
    location.href = new URL(url, origin).href;
  };
  const history = { pushState, replaceState: pushState };
  vi.stubGlobal("window", Object.assign(windowEvents, { history }));
  const { messages, expected, receive } = browserMessages();
  const stop = listenForConfirmationNavigation(messages, location, { shared: true });
  const query = () =>
    currentConfirmationRoute({
      postMessage(message, transfer) {
        receive(
          message,
          expected,
          true,
          transfer.filter((item) => item instanceof MessagePort),
        );
      },
    });
  try {
    const original = await query();
    expect(original).toEqual(expect.stringMatching(/:0$/u));
    history.pushState(null, "", "/devices");
    history.replaceState(null, "", "/diagnostics");
    const returned = await query();
    expect(returned).toBe(original?.replace(/:0$/u, ":2"));
    location.href = `${origin}/devices`;
    windowEvents.dispatchEvent(new Event("popstate"));
    expect(await query()).toBe(original?.replace(/:0$/u, ":3"));
  } finally {
    stop();
  }
  expect(history.pushState).toBe(pushState);
  expect(history.replaceState).toBe(pushState);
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

function wakePage() {
  const events = new EventTarget();
  vi.stubGlobal(
    "BroadcastChannel",
    class {
      addEventListener(...args: Parameters<EventTarget["addEventListener"]>): void {
        events.addEventListener(...args);
      }
      close(): void {}
    },
  );
  const env = clients([], `${origin}/devices`, { shared: true });
  const reply = Promise.withResolvers<MessagePort>();
  const postMessage = vi.fn<(hint: unknown, ports: MessagePort[]) => void>((_, [port]) => {
    if (port !== undefined) reply.resolve(port);
  });
  Object.assign(env.expected, { postMessage });
  const wake = { type: CONFIRM_WAKE, attempt: "tap" };
  const broadcast = (senderOrigin: string, trusted: boolean) => {
    const event = new MessageEvent("message", { data: wake, origin: senderOrigin });
    Object.defineProperty(event, "isTrusted", { value: trusted });
    events.dispatchEvent(event);
  };
  return { ...env, wake, broadcast, reply, postMessage };
}

it("gets the notification target from the registered worker after a same-origin wake", async () => {
  const env = wakePage();
  env.broadcast(origin, true);
  const reply = await env.reply.promise;
  try {
    expect(env.postMessage).toHaveBeenCalledExactlyOnceWith(env.wake, [reply]);
    expect(env.assigned).toEqual([]);
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Private MessagePort.
    reply.postMessage({ ...data, attempt: env.wake.attempt });
    await vi.waitFor(() => {
      expect(env.assigned).toEqual([`${origin}${path}`]);
    });
  } finally {
    env.stop();
    reply.close();
  }
});

it.each([
  { senderOrigin: origin, trusted: false },
  { senderOrigin: "https://other.example", trusted: true },
])(
  "ignores an untrusted or foreign broadcast ($senderOrigin, trusted: $trusted)",
  async ({ senderOrigin, trusted }) => {
    const env = wakePage();
    env.broadcast(senderOrigin, trusted);
    await Promise.resolve();
    expect(env.postMessage).not.toHaveBeenCalled();
    expect(env.assigned).toEqual([]);
    env.stop();
  },
);

it.each([
  { attempt: "other-tap", replaceController: () => {} },
  {
    attempt: "tap",
    replaceController: ({ messages }: ReturnType<typeof wakePage>) => {
      messages.controller = appWorker();
    },
  },
])(
  "ignores a reply for another attempt or from a replaced controller (%#)",
  async ({ attempt, replaceController }) => {
    const env = wakePage();
    env.broadcast(origin, true);
    const reply = await env.reply.promise;
    try {
      const closed = Promise.withResolvers<void>();
      reply.addEventListener(
        "close",
        () => {
          closed.resolve();
        },
        { once: true },
      );
      replaceController(env);
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Private MessagePort.
      reply.postMessage({ ...data, attempt });
      await closed.promise;
      expect(env.assigned).toEqual([]);
    } finally {
      env.stop();
      reply.close();
    }
  },
);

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

const settle = () =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });

/** t578: the guard of app.html has kept the event of a tap, and the app listens only now. */
function lateListener(
  href: string,
  ...tap: Parameters<ReturnType<typeof browserMessages>["receive"]>
) {
  const browser = browserMessages();
  const opened: string[] = [];
  const assigned: string[] = [];
  const location = { origin, href, assign: (url: string | URL) => void assigned.push(String(url)) };
  const open = (target: URL) => void opened.push(target.href);
  const stops: (() => void)[] = [];
  const keep: EventListener = (event) => {
    if (!(event instanceof MessageEvent)) return;
    const options = { shared: true, held: { tap: event, open } };
    stops.push(listenForConfirmationNavigation(browser.messages, location, options));
  };
  browser.messages.addEventListener("message", keep, { once: true });
  browser.receive(...tap);
  const stop = (): void => {
    for (const end of stops) end();
  };
  return { ...browser, opened, assigned, stop };
}

it("opens a tap from before the listener although an update has replaced its worker since", async () => {
  const env = lateListener(`${origin}/`, data, appWorker());
  await settle();
  expect(env.opened).toEqual([`${origin}${path}`]);
  // A message that comes now must be from the worker of now.
  env.receive({ ...data, url: confirmUrl(account, "c".repeat(64), 2000) }, appWorker());
  await settle();
  expect(env.assigned).toEqual([]);
  env.stop();
});

it("opens a tap from before the listener once, in the same document, and the next one as always", async () => {
  const attempt = "00000000-0000-4000-8000-000000000001";
  const env = lateListener(`${origin}/`, { ...data, attempt });
  await settle();
  expect(env.opened).toEqual([`${origin}${path}`]);
  env.receive({ ...data, attempt });
  await settle();
  expect(env.assigned).toEqual([]);
  const next = confirmUrl(account, "c".repeat(64), 2000);
  env.receive({ type: "rime.navigate", url: next });
  await settle();
  expect(env.assigned).toEqual([`${origin}${next}`]);
  expect(env.opened).toHaveLength(1);
  env.stop();
});

it.each<
  [
    string,
    string,
    ...(Parameters<typeof lateListener> extends [string, ...infer Tap] ? Tap : never),
  ]
>([
  ["the request that is open", `${origin}${path}#part`, data],
  ["a synthetic event", `${origin}/`, data, undefined, false],
  ["another address", `${origin}/`, { ...data, url: "/devices" }],
])("does nothing for a tap from before the listener: %s", async (_, href, ...tap) => {
  const env = lateListener(href, ...tap);
  await settle();
  expect(env.opened).toEqual([]);
  expect(env.assigned).toEqual([]);
  env.stop();
});
