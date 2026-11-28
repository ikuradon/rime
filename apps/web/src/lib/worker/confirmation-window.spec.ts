import { afterEach, expect, it, vi } from "vite-plus/test";
import { CONFIRM_ROUTE, confirmUrl } from "../ui/confirm-contract.ts";
import { currentConfirmationRoute, hasVisibleConfirmation } from "./confirmation-window.ts";

afterEach(() => vi.useRealTimers());

it("G5: a matching visible window beats a silent window and a different job", async () => {
  const origin = "https://rime.example";
  const account = "a".repeat(64);
  const job = "b".repeat(64);
  const responding = (routeJob: string) => ({
    visibilityState: "visible" as const,
    postMessage: (_: unknown, ports: MessagePort[]) => {
      ports[0]?.postMessage(origin + confirmUrl(account, routeJob, 1234));
    },
  });
  const silent = { visibilityState: "visible" as const, postMessage() {} };
  const matchAll = () => Promise.resolve([silent, responding("c".repeat(64)), responding(job)]);
  await expect(hasVisibleConfirmation({ matchAll }, origin, account, job)).resolves.toBe(true);
});

it.each([
  { reply: "https://rime.example/", expected: "https://rime.example/" },
  { reply: { href: "https://rime.example/" }, expected: undefined },
  { reply: "not a URL", expected: undefined },
])("validates the response to a current route query ($reply)", async ({ reply, expected }) => {
  const postMessage = vi.fn<(message: unknown, ports: MessagePort[]) => void>((message, ports) => {
    expect(message).toEqual({ type: CONFIRM_ROUTE });
    ports[0]?.postMessage(reply);
  });
  await expect(currentConfirmationRoute({ postMessage })).resolves.toBe(expected);
  expect(postMessage).toHaveBeenCalledOnce();
});

it("ends a route query after 250 ms without a reply", async () => {
  vi.useFakeTimers();
  const settled = vi.fn<(route: string | undefined) => void>();
  const route = currentConfirmationRoute({ postMessage: () => {} }).then(settled);
  await vi.advanceTimersByTimeAsync(249);
  expect(settled).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await route;
  expect(settled.mock.calls).toEqual([[undefined]]);
  expect(vi.getTimerCount()).toBe(0);
});

it("ends a route query immediately when WindowClient.postMessage throws", async () => {
  vi.useFakeTimers();
  await expect(
    currentConfirmationRoute({
      postMessage: () => {
        throw new Error("window closed");
      },
    }),
  ).resolves.toBeUndefined();
  expect(vi.getTimerCount()).toBe(0);
});

it.each([
  { visibilityState: "visible", routeJob: "b", calls: 1, expected: true },
  { visibilityState: "hidden", routeJob: "b", calls: 0, expected: false },
  { visibilityState: "visible", routeJob: "c", calls: 1, expected: false },
] as const)(
  "only suppresses for a visible reply about the same job ($visibilityState, $routeJob)",
  async ({ visibilityState, routeJob, calls, expected }) => {
    const origin = "https://rime.example";
    const account = "a".repeat(64);
    const job = "b".repeat(64);
    const postMessage = vi.fn<(message: unknown, ports: MessagePort[]) => void>(
      (_message, ports) => {
        ports[0]?.postMessage(origin + confirmUrl(account, routeJob.repeat(64), 1234));
      },
    );
    const matchAll = () => Promise.resolve([{ visibilityState, postMessage }]);
    await expect(hasVisibleConfirmation({ matchAll }, origin, account, job)).resolves.toBe(
      expected,
    );
    expect(postMessage).toHaveBeenCalledTimes(calls);
  },
);
