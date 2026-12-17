// oxlint-disable eslint/max-lines -- The pinned-window fixture covers transfer, refusal, and replacement.
import { afterEach, expect, test, vi } from "vite-plus/test";
import { StaleRecoveryHead, type RecoveryCapsule } from "../sync/recovery-capsule.ts";
import { ApiFailure } from "../api/index.ts";
import { MembershipPublishInterrupted } from "./membership-interrupted.ts";
import {
  acceptPopup,
  publishReplacement,
  receiveRecovery,
  sendRecovery,
  sendReplacement,
} from "./recovery-flow.ts";
import { RecoveryChannel } from "./recovery-channel.ts";
import { RecoveryPeerFailed } from "./recovery-peer-failed.ts";
import type { RecoveryRecipient } from "./recovery-kit.ts";
import { RecoveryInProgress } from "./recovery-lock.ts";

const webOrigin = "https://rime.example";
const origin = "https://kit.rime.example";
const nonce = "a".repeat(64);

function setup() {
  const local = fakeWindow();
  const postMessage = vi.fn<(message: unknown, targetOrigin: string) => void>();
  const peer = Object.assign(fakeWindow(), { postMessage });
  const channel = new RecoveryChannel(windowProxy(peer), origin, nonce, windowProxy(local));
  const data = { protocol: "rime-recovery-v1", nonce, kind: "active", data: null };
  const dispatch = (overrides: object = {}) => {
    local.dispatchEvent(
      Object.assign(new Event("message"), {
        origin,
        source: peer,
        data,
        ...overrides,
      }),
    );
  };
  return { channel, data, dispatch, postMessage, peer };
}

afterEach(() => {
  vi.useRealTimers();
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
    await new Promise<void>((done) => {
      setTimeout(done, 0);
    });
    expect(accepted).not.toHaveBeenCalled();
    dispatch();
    await wait;
    expect(accepted).toHaveBeenCalledExactlyOnceWith(null);
    dispatch();
    await expect(channel.wait("active")).rejects.toThrow("recovery_channel");
    channel.send("retired", null);
    expect(postMessage).toHaveBeenCalledExactlyOnceWith({ ...data, kind: "retired" }, origin);
  } finally {
    channel.close();
  }
});

test("a waiting repair recipient requires the current exchange and a recognized offer result", async () => {
  const { channel, data, dispatch } = setup();
  try {
    const reply = channel.wait("repair-offered");
    const offer = { ...data, kind: "repair-offered" };
    dispatch({ data: { ...offer, nonce: "b".repeat(64), data: { result: "cancelled" } } });
    dispatch({ data: { ...offer, data: { result: "unknown" } } });
    dispatch({ data: { ...offer, data: { result: "offered" } } });
    await expect(reply).resolves.toEqual({ result: "offered" });
  } finally {
    channel.close();
  }
});

function fakeWindow() {
  return Object.assign(new EventTarget(), {
    closed: false,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  });
}

function windowProxy(value: EventTarget): Window {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- simulated WindowProxy identity
  return value as unknown as Window;
}

test("remembers a failure even between waits", async () => {
  const { channel, data, dispatch } = setup();
  dispatch({ data: { ...data, kind: "failure" } });
  expect(channel.signal.aborted).toBe(true);
  await expect(channel.wait("active")).rejects.toThrow("recovery_channel");
});

test("interrupts the pending wait within a second after the popup closes", async () => {
  vi.useFakeTimers();
  const { channel, peer } = setup();
  try {
    const pending = channel.wait("active");
    peer.closed = true;
    await Promise.all([
      expect(pending).rejects.toThrow("recovery_channel"),
      vi.advanceTimersByTimeAsync(1000),
    ]);
    expect(channel.signal.aborted).toBe(true);
  } finally {
    channel.close();
  }
});

test.each([
  { kind: "ready", timeout: 45_000 },
  { kind: "offered", timeout: 120_000 },
  { kind: "active", timeout: 300_000 },
  { kind: "transfer", timeout: 300_000 },
  { kind: "stored", timeout: 300_000 },
  { kind: "recovered", timeout: 300_000 },
  { kind: "replacement-active", timeout: 900_000 },
] as const)("uses the deadline for $kind", async ({ kind, timeout }) => {
  vi.useFakeTimers();
  const { channel } = setup();
  const timedOut = vi.fn<(error: unknown) => void>();
  try {
    const pending = channel.wait(kind).catch(timedOut);
    await vi.advanceTimersByTimeAsync(timeout - 1);
    expect(timedOut).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(timedOut).toHaveBeenCalledExactlyOnceWith(new Error("recovery_channel"));
  } finally {
    channel.close();
  }
});

function transmit(
  to: EventTarget,
  from: EventTarget,
  senderOrigin: string,
  receiverOrigin: string,
) {
  return (data: unknown, target: string) => {
    if (target !== receiverOrigin) return;
    const event = Object.assign(new Event("message"), {
      data: structuredClone(data),
      origin: senderOrigin,
      source: from,
    });
    queueMicrotask(() => {
      to.dispatchEvent(event);
    });
  };
}

function endpoints() {
  const kit = fakeWindow();
  const web = fakeWindow();
  Object.assign(kit, { postMessage: transmit(kit, web, webOrigin, origin) });
  Object.assign(web, { postMessage: transmit(web, kit, origin, webOrigin) });
  return {
    kit: new RecoveryChannel(windowProxy(web), webOrigin, nonce, windowProxy(kit)),
    web: new RecoveryChannel(windowProxy(kit), origin, nonce, windowProxy(web)),
  };
}

test.each([
  { error: StaleRecoveryHead, message: "conflict" },
  { error: RecoveryInProgress, message: "recovery_in_progress" },
])("reports $message to the other window", async ({ error, message }) => {
  const { kit, web } = endpoints();
  try {
    const stored = kit.wait("stored");
    web.reportFailure(new error());
    await expect(stored).rejects.toBeInstanceOf(error);
    await expect(kit.wait("stored")).rejects.toThrow(message);
  } finally {
    kit.close();
    web.close();
  }
});

test("runs the page handshake, transfer, retirement and publication through both window channels", async () => {
  const { kit, web } = endpoints();
  const head = { seq: 7, hash: nonce };
  const invitation = { deviceKey: nonce, invite: "example invite", retainedUser: null };
  const capsule: RecoveryCapsule = {
    kitKey: nonce,
    head,
    state: new Uint8Array([1]),
    pending: [],
    grant: new Uint8Array([2]),
  };
  const events: string[] = [];
  const record = (event: string): Promise<void> => {
    events.push(event);
    return Promise.resolve();
  };
  const send = {
    offer(value: RecoveryRecipient) {
      expect(value).toEqual(invitation);
      return record("offer");
    },
    handoff: () => Promise.resolve(capsule),
    retire(value: typeof head) {
      expect(value).toEqual(head);
      return record("retire");
    },
  };
  const receive = {
    recipient: () => invitation,
    activate: () => record("save"),
    stage(value: RecoveryCapsule) {
      expect(value.state).toEqual(new Uint8Array([1]));
      return record("stage");
    },
    complete: () => record("publish").then(() => true),
  };
  try {
    await Promise.all([
      sendRecovery(kit, send, () => {}),
      acceptPopup(web, () => {
        events.push("detach");
      }).then(() => receiveRecovery(web, receive, () => {})),
    ]);
    expect(events).toEqual(["detach", "offer", "save", "stage", "retire", "publish"]);
    expect(capsule.state).toEqual(new Uint8Array([0]));
  } finally {
    kit.close();
    web.close();
  }
});

test("a rejected transfer sends no stored acknowledgement and the kit does not retire", async () => {
  const { kit, web } = endpoints();
  const send = vi.spyOn(web, "send");
  const rejected = new Error("fixture refused the recovery capsule");
  const capsule: RecoveryCapsule = {
    kitKey: nonce,
    head: { seq: 7, hash: nonce },
    state: Uint8Array.of(1),
    pending: [],
    grant: Uint8Array.of(2),
  };
  const sender = {
    offer: () => Promise.resolve(),
    handoff: () => Promise.resolve(capsule),
    retire: vi.fn<() => Promise<void>>(),
  };
  const receiver = {
    recipient: () => ({ deviceKey: nonce, invite: "example invite", retainedUser: null }),
    activate: () => Promise.resolve(),
    stage: () => Promise.reject(rejected),
    complete: vi.fn<() => Promise<boolean>>(),
  };
  try {
    const sending = sendRecovery(kit, sender, () => {});
    const receiving = acceptPopup(web, () => {})
      .then(() => receiveRecovery(web, receiver, () => {}))
      .catch((error: unknown) => {
        // The receiver page reports the error to the sender.
        web.reportFailure(error);
        throw error;
      });
    await Promise.all([
      expect(sending).rejects.toBeInstanceOf(RecoveryPeerFailed),
      expect(receiving).rejects.toBe(rejected),
    ]);
    expect(send.mock.calls.map(([kind]) => kind)).toEqual([
      "ready",
      "recipient",
      "active",
      "failure",
    ]);
    expect(sender.retire).not.toHaveBeenCalled();
    expect(receiver.complete).not.toHaveBeenCalled();
  } finally {
    kit.close();
    web.close();
  }
});

test.each([
  { invite: "example invite", steps: ["offer", "activate", "publish"] },
  { invite: null, steps: ["activate", "retry"] },
])("runs the replacement handshake and publication (invite $invite)", async ({ invite, steps }) => {
  const { kit, web } = endpoints();
  const events: string[] = [];
  const browser = {
    offerReplacement(value: string, deviceKey: string) {
      expect(value).toBe(invite);
      expect(deviceKey).toBe(nonce);
      events.push("offer");
      return Promise.resolve(() => {
        events.push("publish");
        return Promise.resolve();
      });
    },
    publishReplacement(deviceKey: string) {
      expect(deviceKey).toBe(nonce);
      events.push("retry");
      return Promise.resolve();
    },
  };
  try {
    await Promise.all([
      sendReplacement(
        kit,
        () => Promise.resolve({ invite, deviceKey: nonce }),
        async (confirm) => {
          events.push("activate");
          await confirm();
        },
      ),
      acceptPopup(web, () => {}).then(() => publishReplacement(browser, web)),
    ]);
    expect(events).toEqual(steps);
  } finally {
    kit.close();
    web.close();
  }
});

test("a failure with no named reason reaches the other window as its own failure, not as a closed window", async () => {
  const { kit, web } = endpoints();
  try {
    const stored = kit.wait("stored");
    web.reportFailure(new Error("anything else"));
    await expect(stored).rejects.toBeInstanceOf(RecoveryPeerFailed);
  } finally {
    kit.close();
    web.close();
  }
});

test("a window that closes without a reason is still a closed window", async () => {
  const { kit, web } = endpoints();
  try {
    const stored = kit.wait("stored");
    web.send("failure", null);
    await expect(stored).rejects.toThrow("recovery_channel");
    await expect(stored).rejects.not.toBeInstanceOf(RecoveryPeerFailed);
  } finally {
    kit.close();
    web.close();
  }
});

function reasonOf(result: PromiseSettledResult<unknown> | undefined): unknown {
  return result?.status === "rejected" ? result.reason : undefined;
}

/** Runs both sides of a replacement whose popup publish step is `publish`; the popup reports its failure as the page does. */
async function runReplacement(publish: () => Promise<void>) {
  const { kit, web } = endpoints();
  const browser = {
    offerReplacement: () => Promise.resolve(publish),
    publishReplacement: () => Promise.reject(new Error("unused")),
  };
  const confirmed = vi.fn<() => void>();
  try {
    const kitSide = sendReplacement(
      kit,
      () => Promise.resolve({ invite: "example invite", deviceKey: nonce }),
      async (confirm) => {
        await confirm();
        confirmed();
      },
    );
    const popupSide = acceptPopup(web, () => {})
      .then(() => publishReplacement(browser, web))
      .catch((error: unknown) => {
        web.reportFailure(error);
        throw error;
      });
    const [popup, kitResult] = await Promise.allSettled([popupSide, kitSide]);
    return { popup, kit: kitResult, confirmed };
  } finally {
    kit.close();
    web.close();
  }
}

test("the replacement publishes after losing the permission log race once", async () => {
  const publish = vi
    .fn<() => Promise<void>>()
    .mockRejectedValueOnce(new ApiFailure("conflict"))
    .mockResolvedValue();
  const { popup, kit, confirmed } = await runReplacement(publish);
  expect([popup.status, kit.status]).toEqual(["fulfilled", "fulfilled"]);
  expect(publish).toHaveBeenCalledTimes(2);
  expect(confirmed).toHaveBeenCalledOnce();
});

test("the replacement gives up after three lost races: an interrupted publication, and the kit side is told it failed", async () => {
  const publish = vi.fn<() => Promise<void>>().mockRejectedValue(new ApiFailure("conflict"));
  const { popup, kit, confirmed } = await runReplacement(publish);
  expect(publish).toHaveBeenCalledTimes(3);
  expect(reasonOf(popup)).toBeInstanceOf(MembershipPublishInterrupted);
  expect(reasonOf(popup)).toMatchObject({ step: "replacement" });
  expect(reasonOf(kit)).toBeInstanceOf(RecoveryPeerFailed);
  // The kit side learns that the publication was interrupted, which it cannot tell from a lost race.
  expect(reasonOf(kit)).toMatchObject({ interrupted: true });
  expect(confirmed).not.toHaveBeenCalled();
});

test("the replacement does not retry a failure that is not a conflict", async () => {
  const failure = new ApiFailure("network");
  const publish = vi.fn<() => Promise<void>>().mockRejectedValue(failure);
  const { popup, kit } = await runReplacement(publish);
  expect(publish).toHaveBeenCalledOnce();
  expect(reasonOf(popup)).toBe(failure);
  expect(reasonOf(kit)).toBeInstanceOf(RecoveryPeerFailed);
  expect(reasonOf(kit)).toMatchObject({ interrupted: false });
});

function receiveWith(complete: () => Promise<boolean>) {
  const { kit, web } = endpoints();
  const capsule: RecoveryCapsule = {
    kitKey: nonce,
    head: { seq: 7, hash: nonce },
    state: Uint8Array.of(1),
    pending: [],
    grant: Uint8Array.of(2),
  };
  const sender = {
    offer: () => Promise.resolve(),
    handoff: () => Promise.resolve({ ...capsule, state: Uint8Array.of(1) }),
    retire: () => Promise.resolve(),
  };
  const receiver = {
    recipient: () => ({ deviceKey: nonce, invite: "example invite", retainedUser: null }),
    activate: () => Promise.resolve(),
    stage: () => Promise.resolve(),
    complete,
  };
  return Promise.allSettled([
    sendRecovery(kit, sender, () => {}),
    acceptPopup(web, () => {})
      .then(() => receiveRecovery(web, receiver, () => {}))
      .catch((error: unknown) => {
        web.reportFailure(error);
        throw error;
      }),
  ]).finally(() => {
    kit.close();
    web.close();
  });
}

test("the 4.7 receipt publishes after losing the permission log race, and gives up after three", async () => {
  const once = vi
    .fn<() => Promise<boolean>>()
    .mockRejectedValueOnce(new ApiFailure("conflict"))
    .mockResolvedValue(true);
  expect((await receiveWith(once)).map(({ status }) => status)).toEqual(["fulfilled", "fulfilled"]);
  expect(once).toHaveBeenCalledTimes(2);
  const always = vi.fn<() => Promise<boolean>>().mockRejectedValue(new ApiFailure("conflict"));
  const [, receiving] = await receiveWith(always);
  expect(always).toHaveBeenCalledTimes(3);
  const reason = reasonOf(receiving);
  expect(reason).toBeInstanceOf(MembershipPublishInterrupted);
  expect(reason).toMatchObject({ step: "receipt" });
});
