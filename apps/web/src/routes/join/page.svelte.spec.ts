import { cleanup, render, screen, waitFor } from "@testing-library/svelte";
import userEvent from "@testing-library/user-event";
import { sleep } from "../../lib/ui/time.ts";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  startJoining: vi.fn<() => Promise<unknown>>(),
  pollJoining: vi.fn<() => Promise<unknown>>(),
  listeners: [] as ((event: MessageEvent<unknown>) => void)[],
}));

class FakeBroadcast {
  addEventListener(_type: string, listener: (event: MessageEvent<unknown>) => void): void {
    mocks.listeners.push(listener);
  }
  close(): void {
    mocks.listeners.length = 0;
  }
}

vi.mock("$app/paths", () => ({ resolve: (path: string) => path }));
vi.mock("../../lib/ui/app.svelte.ts", () => ({
  app: { phase: "none", rt: {}, boot: { kind: "none" }, adopt: vi.fn<() => Promise<void>>() },
}));
vi.mock("../../lib/ui/device-flow.ts", () => ({
  startJoining: mocks.startJoining,
  pollJoining: mocks.pollJoining,
}));

const { default: Page } = await import("./+page.svelte");

beforeEach(() => {
  vi.stubGlobal("BroadcastChannel", FakeBroadcast);
  mocks.startJoining.mockResolvedValue({
    attempt: { free: vi.fn<() => void>() },
    invite: "rime-pair:xyz",
    inviteUntil: Date.now() + 600_000,
  });
  mocks.pollJoining.mockResolvedValue(null);
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

test("D: an enrollment notice runs the next poll at once instead of waiting for the timer", async () => {
  render(Page);
  await userEvent.setup().click(screen.getByRole("button", { name: "招待コードを作る" }));
  await waitFor(() => {
    expect(mocks.pollJoining).toHaveBeenCalledTimes(1);
  });
  // 次の定期の照会は 2 秒後。知らせはそれを待たない。
  for (const listener of mocks.listeners) {
    listener(new MessageEvent("message", { data: { type: "devices_changed" } }));
  }
  await sleep(100);
  expect(mocks.pollJoining).toHaveBeenCalledTimes(1);
  for (const listener of mocks.listeners) {
    listener(new MessageEvent("message", { data: { type: "enrollment" } }));
  }
  await waitFor(() => {
    expect(mocks.pollJoining).toHaveBeenCalledTimes(2);
  });
  cleanup();
  expect(mocks.listeners).toHaveLength(0);
});
