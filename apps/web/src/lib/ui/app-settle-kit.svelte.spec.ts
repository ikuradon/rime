import { expect, test, vi } from "vite-plus/test";
import type { DeviceInfo, DeviceList, KeyPurpose } from "@rime/api-types";
import { ApiClient } from "../api/index.ts";
import { WorkerDiagnostics } from "../storage/index.ts";
import {
  approvalFixtureOrigin as origin,
  seedCurrentAccount,
} from "../storage/test-job-support.ts";
import { freshFactory, hex, mockConnection, rawDb, tab } from "../storage/test-support.ts";
import { diagnosticsDatabase, useDiagnosticsDatabase } from "../storage/diagnostic-ring.ts";
import type { Account } from "./account-flow.ts";
import { AppState } from "./app.svelte.ts";

const accountId = hex(1);
const device = hex(2);
const kitKey = hex(7);
const pairs = { user: hex(8), signer: hex(9) };
const roster: DeviceList = {
  account_id: accountId,
  user_key: hex(3),
  signer_key: hex(4),
  devices: [
    {
      device_key: device,
      name: "this browser",
      kind: "browser",
      state: "active",
      created_at: 0,
      pairs: [],
    },
  ],
};

/** The roster with the kit, whose active pairs have these ids. */
function withKit(state: DeviceInfo["state"], ids: Partial<Record<KeyPurpose, string>>): DeviceList {
  const kitPairs = (["user", "signer"] as const).flatMap((purpose) => {
    const id = ids[purpose];
    return id === undefined
      ? []
      : [{ pair_id: id, purpose, state: "active" as const, device_share: hex(2, 33) }];
  });
  return {
    ...roster,
    devices: [
      ...roster.devices,
      {
        device_key: kitKey,
        name: "Kit",
        kind: "recovery_kit",
        state,
        created_at: 0,
        kit_generation: 1,
        pairs: kitPairs,
      },
    ],
  };
}

/** The kit's wait over a storage whose next opens fail with `failures` (an exception per attempt), then recover. */
async function waiting(failures: Error[] = [], list: DeviceList = roster) {
  const real = tab(freshFactory());
  const db = mockConnection(() => {
    if (failures.length > 0)
      return Promise.reject(failures.shift() ?? new Error("no failure queued"));
    return rawDb(real);
  });
  // The rows the app writes through `db` land in the diagnostics database that the test reads through `real`.
  useDiagnosticsDatabase(db, diagnosticsDatabase(real));
  const transport = vi.fn<typeof fetch>(() => Promise.resolve(Response.json(list)));
  const app = new AppState();
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- only settleKit's dependencies are needed
  const account = {
    accountId,
    key: { publicKey: device },
    rt: { db, origin, wasm: {} },
    api: new ApiClient(
      origin,
      1,
      { publicKey: device, signRequest: () => "fixture-signature" },
      transport,
    ),
  } as Account;
  app.account = account;
  await seedCurrentAccount(real, device, accountId);
  const finish = vi.fn<() => Promise<void>>(() => Promise.resolve());
  const job = { account: accountId, key: kitKey, pairs, finish };
  return { account, app, db: real, finish, job, transport };
}

/** All tries of one step (t544): a loss that lasts. */
const lasting = (lost: Error): Error[] => Array.from({ length: 7 }, () => lost);

test("a storage connection lost for a moment does not end the wait", async () => {
  const { app, db, finish, job } = await waiting([new DOMException("lost", "UnknownError")]);
  try {
    await expect(app.settleKit(job, new AbortController().signal)).resolves.toBe("ended");
    expect(finish).toHaveBeenCalledTimes(1);
  } finally {
    db.close();
  }
});

test("a lost storage connection ends the wait with the exception, not a result, and keeps the job", async () => {
  const lost = new DOMException("Connection to Indexed Database server lost.", "UnknownError");
  const { app, db, finish, job } = await waiting(lasting(lost));
  const stop = new AbortController();
  try {
    await expect(app.settleKit(job, stop.signal)).rejects.toBe(lost);
    expect(finish).not.toHaveBeenCalled();
    expect(app.publishedMembers).toBeUndefined();
    // The same job can be waited for again once the storage works.
    stop.abort();
    await expect(app.settleKit(job, stop.signal)).resolves.toBe("closed");
    expect(finish).not.toHaveBeenCalled();
  } finally {
    db.close();
  }
});

test("a lost storage connection leaves one local diagnostic row with the name and a fixed code only", async () => {
  const secret = "platform-detail-that-must-not-be-kept";
  const { app, db, job } = await waiting(lasting(new DOMException(secret, "UnknownError")));
  try {
    await expect(app.settleKit(job, new AbortController().signal)).rejects.toMatchObject({
      name: "UnknownError",
    });
    const diagnostics = new WorkerDiagnostics(db);
    await expect.poll(async () => (await diagnostics.read()).length).toBe(1);
    const [row] = await diagnostics.read();
    expect(row).toMatchObject({
      event: "storage-lost",
      errorName: "UnknownError",
      result: "failed",
    });
    expect(JSON.stringify(row)).not.toContain(secret);
  } finally {
    db.close();
  }
});

test("a kit that the server no longer lists ends the wait at once and releases the registration", async () => {
  const { app, db, finish, job } = await waiting();
  try {
    await expect(app.settleKit(job, new AbortController().signal)).resolves.toBe("ended");
    expect(finish).toHaveBeenCalledTimes(1);
  } finally {
    db.close();
  }
});

test("a kit that is active with this attempt's pairs is reported as published", async () => {
  const { app, db, finish, job } = await waiting([], withKit("active", pairs));
  app.refreshMembership = () => Promise.resolve(new Set([kitKey]));
  try {
    await expect(app.settleKit(job, new AbortController().signal)).resolves.toBe("published");
    expect(finish).toHaveBeenCalledTimes(1);
  } finally {
    db.close();
  }
});

// The same code can be pasted in a second browser once both enrollments of this attempt have closed: same kit key, fresh
// pairs. Its success is not this attempt's, and half of it says that this attempt can no longer finish.
test.each([
  { name: "active", list: withKit("active", { user: hex(11), signer: hex(12) }) },
  { name: "half registered", list: withKit("enrolling", { user: hex(11) }) },
  { name: "active with one pair of each", list: withKit("active", { ...pairs, signer: hex(12) }) },
])("another attempt's kit ($name) is never reported as this attempt's result", async ({ list }) => {
  const { app, db, finish, job } = await waiting([], list);
  app.refreshMembership = () => Promise.resolve(new Set([kitKey]));
  try {
    await expect(app.settleKit(job, new AbortController().signal)).resolves.toBe("other");
    expect(finish).toHaveBeenCalledTimes(1);
  } finally {
    db.close();
  }
});

test("a page restored from the back/forward cache forgets the waiting kit on any route", async () => {
  const { account, app, db, job } = await waiting();
  try {
    await app.adopt(account, true);
    app.kitWait = job;
    globalThis.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: false }));
    expect(app.kitWait).toBe(job);
    globalThis.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
    expect(app.kitWait).toBeUndefined();
  } finally {
    app.close();
    db.close();
  }
});

test("other failures of the wait are rethrown without a storage-lost row", async () => {
  const { app, db, job } = await waiting([new DOMException("quota", "QuotaExceededError")]);
  try {
    await expect(app.settleKit(job, new AbortController().signal)).rejects.toMatchObject({
      name: "QuotaExceededError",
    });
    const diagnostics = new WorkerDiagnostics(db);
    await diagnostics.flush();
    expect(await diagnostics.read()).toEqual([]);
  } finally {
    db.close();
  }
});
