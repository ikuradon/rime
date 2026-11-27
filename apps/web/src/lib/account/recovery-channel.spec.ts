import { afterEach, expect, test, vi } from "vite-plus/test";
import { RecoveryChannel } from "./recovery-channel.ts";

const origin = "https://kit.rime.example";
const nonce = "a".repeat(64);

function setup() {
  const window = Object.assign(new EventTarget(), { setTimeout, clearTimeout });
  vi.stubGlobal("window", window);
  const postMessage = vi.fn<(message: unknown, targetOrigin: string) => void>();
  const peer = { postMessage };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- simulated WindowProxy identity
  const channel = new RecoveryChannel(peer as unknown as Window, origin, nonce);
  const data = { protocol: "rime-recovery-v1", nonce, kind: "active", data: null };
  const dispatch = (overrides: object = {}) => {
    window.dispatchEvent(
      Object.assign(new Event("message"), {
        origin,
        source: peer,
        data,
        ...overrides,
      }),
    );
  };
  return { channel, data, dispatch, postMessage };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

test("accepts a well-formed message only from the pinned window, origin and nonce", async () => {
  const { channel, data, dispatch, postMessage } = setup();
  try {
    const accepted = vi.fn<(value: null) => void>();
    const wait = channel.wait("active").then(accepted);
    dispatch({ origin: origin + ".other" });
    dispatch({ source: {} });
    dispatch({ data: { ...data, nonce: "b".repeat(64) } });
    dispatch({ data: { ...data, data: "not null" } });
    dispatch({ data: { ...data, kind: "stored" } });
    await Promise.resolve();
    expect(accepted).not.toHaveBeenCalled();
    dispatch();
    await wait;
    expect(accepted).toHaveBeenCalledExactlyOnceWith(null);
    dispatch();
    await expect(channel.wait("active")).rejects.toThrow("recovery_channel");
    channel.send("stored", null);
    expect(postMessage).toHaveBeenCalledExactlyOnceWith({ ...data, kind: "stored" }, origin);
  } finally {
    channel.close();
  }
});
