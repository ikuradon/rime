import { afterEach, expect, it, vi } from "vite-plus/test";
import { CONFIRM_NAVIGATION, CONFIRM_WAKE, confirmUrl } from "../ui/confirm-contract.ts";
import { ConfirmationClickHints } from "./confirmation-click-hints.ts";

const message = {
  type: CONFIRM_NAVIGATION,
  url: confirmUrl("a".repeat(64), "b".repeat(64), 2000),
  attempt: "notice-attempt",
} as const;

afterEach(() => vi.useRealTimers());

it("publishes only a wake ID and gives the target once to the window selected by the SW", async () => {
  const postMessage = vi.fn<(value: unknown) => void>();
  const hints = new ConfirmationClickHints({ postMessage });
  const delivery = hints.wake("selected-window", message);
  const { port1, port2 } = new MessageChannel();
  const reply = vi.spyOn(port2, "postMessage");
  try {
    expect(postMessage).toHaveBeenCalledExactlyOnceWith({
      type: CONFIRM_WAKE,
      attempt: message.attempt,
    });
    hints.reply("other-window", message.attempt, port2);
    expect(reply).not.toHaveBeenCalled();
    const selected = new MessageChannel();
    const sent = vi.spyOn(selected.port2, "postMessage");
    hints.reply("selected-window", message.attempt, selected.port2);
    expect(sent).toHaveBeenCalledExactlyOnceWith(message);
    selected.port1.close();
    await expect(delivery).resolves.toBe(true);
    const replay = new MessageChannel();
    const replayed = vi.spyOn(replay.port2, "postMessage");
    hints.reply("selected-window", message.attempt, replay.port2);
    expect(replayed).not.toHaveBeenCalled();
    replay.port1.close();
  } finally {
    port1.close();
  }
});

it("expires a broadcast that a page did not acknowledge", async () => {
  vi.useFakeTimers();
  const hints = new ConfirmationClickHints({ postMessage: vi.fn<(value: unknown) => void>() });
  const delivery = hints.wake("selected-window", message);
  await vi.advanceTimersByTimeAsync(250);
  await expect(delivery).resolves.toBe(false);
  const { port1, port2 } = new MessageChannel();
  const reply = vi.spyOn(port2, "postMessage");
  hints.reply("selected-window", message.attempt, port2);
  expect(reply).not.toHaveBeenCalled();
  port1.close();
});
