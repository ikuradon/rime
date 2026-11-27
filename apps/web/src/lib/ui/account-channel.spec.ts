import { expect, test, vi } from "vite-plus/test";
import { listenAccount } from "./account-channel.ts";

test("only the wanted, well-formed account notices reach the handler, and close releases it", () => {
  let listener: ((event: MessageEvent<unknown>) => void) | undefined;
  const close = vi.fn<() => void>();
  const handler = vi.fn<(message: { type: string }) => void>();
  const stop = listenAccount(["enrollment"], handler, () => ({
    addEventListener: (_type, next) => {
      listener = next;
    },
    close,
  }));
  const send = (data: unknown) => listener?.(new MessageEvent("message", { data }));
  send({ type: "enrollment" });
  send({ type: "devices_changed" });
  send({ type: "nope" });
  send("text");
  send(null);
  expect(handler).toHaveBeenCalledTimes(1);
  stop();
  expect(close).toHaveBeenCalledTimes(1);
});
