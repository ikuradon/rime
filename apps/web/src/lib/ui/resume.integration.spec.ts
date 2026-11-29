import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from "vite-plus/test";
import {
  available,
  launchDeviceServer,
  observePost,
  rejectOnce,
  type DeviceServer,
} from "../account/integration-support.ts";
import { devices } from "../account/index.ts";
import { nsecOf } from "../storage/wasm-support.ts";
import { boot } from "./account-flow.ts";
import { browser, registerOwner, required, storage, stubStorage } from "./flow-support.ts";
import { readyAccount, resumable, skewedClock } from "./session-support.ts";
import { Registration } from "./registration-flow.ts";

let server: DeviceServer;
beforeAll(async () => {
  if (available) server = await launchDeviceServer(6);
}, 15_000);
afterAll(async () => {
  if (available) await server?.close();
});
beforeEach(stubStorage);
afterEach(() => {
  vi.unstubAllGlobals();
});

/** n 回目の呼び出しだけ conflict にする通信。 */
function failingOn(step: "dkg_round1" | "dkg_round2", nth: number): typeof fetch {
  let calls = 0;
  const once = rejectOnce("conflict", 409, () => {
    calls += 1;
    return calls === nth;
  });
  return observePost(step, once, server.forward);
}

/** 新しいページ状態: 保存した非秘密の記録とブラウザの保存先だけから再開する。 */
async function reload(rt: Awaited<ReturnType<typeof browser>>) {
  const next = { ...rt, transport: server.forward };
  const { key, saved } = resumable(await boot(next));
  return { next, saved, resumed: Registration.resume(next, key, saved) };
}

test.skipIf(!available)(
  "after a reload with A already active the registration resumes without redoing A",
  async () => {
    const rt = await browser(server, failingOn("dkg_round1", 2));
    const registration = await Registration.start(rt, {
      kind: "dkg",
      name: "Reload",
      invite: server.invite(0),
    });
    await expect(registration.run()).rejects.toMatchObject({ code: "conflict" });
    await registration.free();
    const { resumed } = await reload(rt);
    const { account } = await resumed.run();
    const list = await devices(account.api);
    expect(list.devices[0]?.state).toBe("active");
    expect(list.devices[0]?.pairs.filter((pair) => pair.state === "active")).toHaveLength(2);
    expect(storage.has("rime.registration")).toBe(false);
  },
  60_000,
);

test.skipIf(!available)(
  "retrying on the same screen after B's round 2 failed keeps the accepted round 1",
  async () => {
    const rt = await browser(server, failingOn("dkg_round2", 2));
    const registration = await Registration.start(rt, {
      kind: "dkg",
      name: "Same screen",
      invite: server.invite(4),
    });
    await expect(registration.run()).rejects.toMatchObject({ code: "conflict" });
    expect(registration.step).toBe("signer");
    // 同じ画面の「B をやり直す」: 受理済みの round 1 を別の DKG 状態でやり直さない。
    const { account } = await registration.run();
    const pairs = required((await devices(account.api)).devices[0], "the device").pairs;
    expect(pairs.filter((pair) => pair.state === "active")).toHaveLength(2);
  },
  60_000,
);

test.skipIf(!available)(
  "after a reload with B half done the old B is cancelled and redone, A is kept",
  async () => {
    const rt = await browser(server, failingOn("dkg_round2", 2));
    const registration = await Registration.start(rt, {
      kind: "dkg",
      name: "Half",
      invite: server.invite(1),
    });
    await expect(registration.run()).rejects.toMatchObject({ code: "conflict" });
    await registration.free();
    const { resumed, saved } = await reload(rt);
    const before = saved.ops.signer;
    const { account } = await resumed.run();
    expect(saved.ops.signer).not.toBe(before);
    const pairs = required((await devices(account.api)).devices[0], "the device").pairs;
    expect(pairs.filter((pair) => pair.state === "active")).toHaveLength(2);
  },
  60_000,
);

test.skipIf(!available)(
  "a requested takeover survives a reload: status is re-read and it is not cancelled",
  async () => {
    const nsec = nsecOf(new Uint8Array(32).fill(21));
    const owner = await Registration.start(await browser(server), {
      kind: "import",
      name: "Owner",
      invite: server.invite(2),
    });
    await owner.run(nsec);
    const rt = await browser(server);
    const registration = await Registration.start(rt, {
      kind: "import",
      name: "New",
      invite: server.invite(3),
    });
    await expect(registration.run(nsec)).rejects.toMatchObject({ code: "key_in_use" });
    await registration.requestTakeover();
    expect(storage.has("rime.registration")).toBe(false);
    await registration.free();

    const { resumed } = await reload(rt);
    expect(resumed.transferRequested).toBe(true);
    expect((await resumed.checkTransfer()).state).toBe("pending");
    await expect(resumed.run(nsec)).rejects.toMatchObject({ code: "conflict" });
    expect((await resumed.checkTransfer()).state).toBe("pending");
  },
  90_000,
);

test.skipIf(!available)(
  "the account's clock is corrected at boot, so deadlines use server time",
  async () => {
    const owner = await registerOwner(server, 5);
    const rt = { ...owner.rt, transport: skewedClock(server, 10) };
    const account = readyAccount(await boot(rt));
    expect(account.api.now() - Math.floor(Date.now() / 1000)).toBeGreaterThan(5);
  },
  60_000,
);
