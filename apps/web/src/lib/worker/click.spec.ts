import { expect, it } from "vite-plus/test";
import { openNotificationTarget } from "./click.ts";
import { confirmUrl } from "../ui/confirm-contract.ts";
import { listenForConfirmationNavigation } from "../ui/confirm-navigation.ts";

const origin = "https://rime.example";
const path = confirmUrl("a".repeat(64), "b".repeat(64), 2000);

function clients(urls: string[], href = `${origin}/`) {
  const focused: string[] = [];
  const opened: string[] = [];
  const navigated: string[] = [];
  const messages = new EventTarget();
  const assigned: string[] = [];
  const stop = listenForConfirmationNavigation(messages, {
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
    messages,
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
            postMessage: (data: unknown) =>
              messages.dispatchEvent(new MessageEvent("message", { data })),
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

it.each([
  `/\\evil.example${path}`,
  `/\t/evil.example${path}`,
  `https://evil.example${path}`,
  "/devices",
  "/confirm",
])("rejects an unsafe or incomplete notification link %j on both sides", async (url) => {
  const env = clients([`${origin}/`]);
  await openNotificationTarget(env.api, origin, { url });
  env.messages.dispatchEvent(new MessageEvent("message", { data: { type: "rime.navigate", url } }));
  expect(env.focused).toEqual([]);
  expect(env.opened).toEqual([]);
  expect(env.navigated).toEqual([]);
  expect(env.assigned).toEqual([]);
});
