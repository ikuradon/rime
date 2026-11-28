import { afterEach, expect, it, vi } from "vite-plus/test";
import { CONFIRM_ROUTE } from "../ui/confirm-contract.ts";
import { currentConfirmationRoute } from "./confirmation-window.ts";

afterEach(() => vi.useRealTimers());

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
