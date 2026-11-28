// oxlint-disable eslint/max-lines -- exercise the worker and page sides with the same browser fixture
import { afterEach, expect, it, vi } from "vite-plus/test";
import { openNotificationTarget, type ClientsLike } from "./click.ts";
import { confirmUrl } from "../ui/confirm-contract.ts";
import { listenForConfirmationNavigation } from "../ui/confirm-navigation.ts";

const origin = "https://rime.example";
const account = "a".repeat(64);
const job = "b".repeat(64);
const path = confirmUrl(account, job, 2000);
const data = { type: "rime.navigate", url: path };
const sharedClick = { shared: true, localTrace: () => {} };

afterEach(() => vi.unstubAllGlobals());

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

it("opens a shared confirmation when both navigation and messaging fail", async () => {
  const env = clients([`${origin}/devices`], undefined, { messageFails: true });
  await openNotificationTarget(env.api, origin, { url: path }, undefined, sharedClick);
  expect(env.focused).toEqual([`${origin}/devices`]);
  expect(env.navigated).toEqual([`${origin}${path}`]);
  expect(env.opened).toEqual([`${origin}${path}`]);
  expect(env.assigned).toEqual([]);
  env.stop();
});

it("uses a successful navigation hint when the shared client cannot navigate", async () => {
  const env = clients([`${origin}/devices`]);
  await openNotificationTarget(env.api, origin, { url: path }, undefined, sharedClick);
  expect(env.navigated).toEqual([`${origin}${path}`]);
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
    [`${origin}/devices`, { href: `${origin}/devices` }],
    [`${origin}/`, { href: current }],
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

it("navigates a window that left the requested shared job via an in-app route", async () => {
  const loaded = `${origin}${path}`;
  const current = `${origin}/devices`;
  const env = clients([loaded], current, { shared: true });
  await openNotificationTarget(env.api, origin, { url: path }, undefined, {
    ...sharedClick,
    currentRoute: () => Promise.resolve({ href: current }),
  });
  expect(env.navigated).toEqual([loaded]);
  env.stop();
});

it.each([confirmUrl("c".repeat(64), job, 3000), confirmUrl(account, "c".repeat(64), 3000)])(
  "still navigates a shared page displaying another account or job (%s)",
  async (current) => {
    const href = `${origin}${current}`;
    const env = clients([href], href, { shared: true });
    await openNotificationTarget(env.api, origin, { url: path }, undefined, sharedClick);
    expect(env.navigated).toEqual([`${origin}${path}`]);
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
