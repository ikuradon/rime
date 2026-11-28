/* oxlint-disable vitest/no-conditional-in-test, typescript/no-unsafe-type-assertion, eslint/max-lines-per-function, import/max-dependencies -- 追加の修正（t110）の回帰試験。画面が使う関数を実サーバでつなぐ */
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { devices } from "../account/index.ts";
import {
  available,
  launchDeviceServer,
  type DeviceServer,
} from "../account/integration-support.ts";
import { PairingLockError } from "../pairing/lock.ts";
import type { SasView } from "../pairing/sas-driver.ts";
import { until } from "../pairing/sas-support.ts";
import { loadCurrentDeviceKey, loadSasBudget } from "../storage/index.ts";
import {
  addAfterSas,
  pollJoining,
  sasRecipient,
  startJoining,
  startSasAdding,
  startSasJoining,
} from "./device-flow.ts";
import { browser, registerOwner, required, stubStorage } from "./flow-support.ts";

let server: DeviceServer;
beforeEach(async () => {
  stubStorage();
  if (available) server = await launchDeviceServer(2);
}, 20_000);
afterEach(async () => {
  vi.unstubAllGlobals();
  if (available) await server?.close();
});

async function currentKey(rt: Awaited<ReturnType<typeof browser>>): Promise<string | undefined> {
  const stored = await loadCurrentDeviceKey(rt.db);
  stored?.bytes.fill(0);
  return stored?.publicKey;
}

// H1: a tab that cannot take the lock never touches the browser's current key.
test.skipIf(!available)(
  "H1: a second tab refused by the lock leaves the current device key alone (QR and SAS)",
  async () => {
    const rt = await browser(server);
    const first = required(await startJoining(rt), "the first attempt");
    const mine = await currentKey(rt);
    expect(mine).toBeDefined();
    // a second tab of the same profile (same database and locks) starts the other way, and the same way
    await expect(startSasJoining(rt, () => {})).rejects.toBeInstanceOf(PairingLockError);
    await expect(startJoining(rt)).rejects.toBeInstanceOf(PairingLockError);
    expect(await currentKey(rt)).toBe(mine);
    await first.trial?.close("done");
  },
  30_000,
);

test.skipIf(!available)(
  "H1: switching or retrying on the same page keeps the key that was chosen first",
  async () => {
    const rt = await browser(server);
    const first = required(await startJoining(rt), "the first attempt");
    const mine = await currentKey(rt);
    await first.trial?.close("switch");
    // the page still holds its boot state (no key): the retry must reuse the stored key
    const second = required(await startSasJoining(rt, () => {}), "SAS");
    expect(await currentKey(rt)).toBe(mine);
    expect(second.key.publicKey).toBe(mine);
    await second.trial.close("done");
    second.driver.stop();
    const third = required(await startJoining(rt), "QR again");
    expect(third.attempt.key.publicKey).toBe(mine);
    await third.trial?.close("done");
  },
  30_000,
);

// H1 (b): the SAS slot is recorded before the first request of that attempt.
test.skipIf(!available)(
  "H1: no request of a SAS attempt is sent before its start is spent",
  async () => {
    const owner = await browser(server);
    const rt = await browser(server);
    void owner;
    const early: string[] = [];
    const transport: typeof fetch = async (input, init) => {
      const budget = await loadSasBudget(rt.db, rt.origin, "d2");
      if (budget === undefined)
        early.push(
          new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url)
            .pathname,
        );
      return server.forward(input, init);
    };
    const traced = { ...rt, transport };
    const joining = required(await startSasJoining(traced, () => {}), "SAS");
    await until(() => true, "start");
    expect(early).toEqual([]);
    await joining.trial.close("done");
    joining.driver.stop();
  },
  30_000,
);

// M3: "added" is shown only when the target's own A and B are active.
test.skipIf(!available)(
  "M3: the device is confirmed only once the target's A and B are active",
  async () => {
    const owner = await registerOwner(server, 0);
    const second = await browser(server);
    const views: { d1?: SasView; d2?: SasView } = {};
    const joining = required(
      await startSasJoining(second, (view) => {
        views.d2 = view;
      }),
      "SAS joining",
    );
    await until(() => views.d2?.phase === "waiting", "the sid");
    const adding = await startSasAdding(owner, required(views.d2, "view").sid, (view) => {
      views.d1 = view;
    });
    await until(
      () => views.d1?.phase === "comparing" && views.d2?.phase === "comparing",
      "both comparing",
      20_000,
    );
    await adding.driver.confirm();
    await joining.driver.confirm();
    const [o1, o2] = await Promise.all([adding.driver.result(), joining.driver.result()]);
    if (!o1.ok || !o2.ok) throw new Error("expected both to verify");
    const added = await addAfterSas(owner, adding, o1, "Phone");
    // the owner itself is active and nobody else is enrolling, yet the target is not done
    expect((await devices(owner.api)).devices.some((d) => d.state === "active")).toBe(true);
    expect(await added.confirmed()).toBe(false);
    const attempt = sasRecipient(second, joining, o2);
    required(await pollJoining(second, attempt), "an active second browser");
    expect(await added.confirmed()).toBe(true);
    await added.finish();
    await joining.trial.close("done");
  },
  60_000,
);
