import { cleanup, render, screen, waitFor } from "@testing-library/svelte";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { ApiFailure } from "../../lib/api/error.ts";

type Transfer = { state: string; effective_at: number };
const mocks = vi.hoisted(() => ({
  run: vi.fn<(nsec?: string) => Promise<unknown>>(),
  requestTakeover: vi.fn<() => Promise<Transfer>>(),
  checkTransfer: vi.fn<() => Promise<Transfer>>(),
  adopt: vi.fn<() => Promise<void>>(),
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

vi.mock("$app/navigation", () => ({ goto: vi.fn<() => void>() }));
vi.mock("$app/paths", () => ({ resolve: (path: string) => path }));
vi.mock("../../lib/ui/app.svelte.ts", () => ({
  app: {
    phase: "none",
    info: { registration: "open" },
    rt: {},
    boot: { kind: "none" },
    adopt: mocks.adopt,
  },
}));
vi.mock("../../lib/ui/registration-flow.ts", () => ({
  Registration: {
    start: () =>
      Promise.resolve({
        kind: "import",
        step: "user",
        run: mocks.run,
        requestTakeover: mocks.requestTakeover,
        checkTransfer: mocks.checkTransfer,
      }),
    resume: vi.fn<() => void>(),
  },
  forgetRegistration: vi.fn<() => void>(),
}));

const { default: Page } = await import("./+page.svelte");

beforeEach(() => {
  vi.stubGlobal("BroadcastChannel", FakeBroadcast);
  mocks.run.mockRejectedValueOnce(new ApiFailure("key_in_use", 409));
  mocks.requestTakeover.mockResolvedValue({ state: "pending", effective_at: 4_000_000_000 });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

/** nsec を入れて取り込みを始め、key_in_use で移管の画面にする。 */
async function toTakeover(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  render(Page);
  await user.click(screen.getByLabelText(/いま使っている鍵（nsec）を取り込む/u));
  await user.click(screen.getByLabelText(/この限界を理解したうえで/u));
  await user.type(screen.getByLabelText("nsec"), "nsec1first");
  await user.click(screen.getByRole("button", { name: "取り込んで登録する" }));
  await user.click(await screen.findByRole("button", { name: "移管を申請する" }));
  await screen.findByRole("button", { name: "状態を確かめる" });
}

const passwordValues = () =>
  [...document.querySelectorAll<HTMLInputElement>("input[type=password]")].map((i) => i.value);

test("C: asking for the transfer status takes no nsec, and none is shown while pending", async () => {
  mocks.checkTransfer.mockResolvedValue({ state: "pending", effective_at: 4_000_000_000 });
  const user = userEvent.setup();
  await toTakeover(user);
  await user.click(screen.getByRole("button", { name: "状態を確かめる" }));
  await waitFor(() => {
    expect(mocks.checkTransfer).toHaveBeenCalledTimes(1);
  });
  expect(document.querySelectorAll("input[type=password]")).toHaveLength(0);
  expect(screen.queryByRole("button", { name: "取り込みを完了する" })).toBeNull();
});

test("C: once confirmed, the nsec is taken only for completing and cleared whatever the result", async () => {
  mocks.checkTransfer.mockResolvedValue({ state: "completed", effective_at: 4_000_000_000 });
  mocks.run.mockRejectedValueOnce(new ApiFailure("unavailable"));
  const user = userEvent.setup();
  await toTakeover(user);
  await user.click(screen.getByRole("button", { name: "状態を確かめる" }));
  await user.type(await screen.findByLabelText("nsec"), "nsec1second");
  await user.click(screen.getByRole("button", { name: "取り込みを完了する" }));
  await waitFor(() => {
    expect(mocks.run).toHaveBeenLastCalledWith("nsec1second");
  });
  // 失敗しても、入力欄と状態に残らない。
  await screen.findByRole("alert");
  expect(passwordValues().every((value) => value === "")).toBe(true);
});

test("D: an enrollment notice while this screen is open runs the existing status query", async () => {
  mocks.checkTransfer.mockResolvedValue({ state: "pending", effective_at: 4_000_000_000 });
  const user = userEvent.setup();
  await toTakeover(user);
  expect(mocks.checkTransfer).not.toHaveBeenCalled();
  for (const listener of mocks.listeners) {
    listener(new MessageEvent("message", { data: { type: "enrollment" } }));
    listener(new MessageEvent("message", { data: { type: "bogus" } }));
  }
  await waitFor(() => {
    expect(mocks.checkTransfer).toHaveBeenCalledTimes(1);
  });
  cleanup();
  expect(mocks.listeners).toHaveLength(0);
});
