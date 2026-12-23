import { expect, test, vi } from "vite-plus/test";
import type { DeviceList } from "@rime/api-types";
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

/** The kit's wait over a storage whose next opens fail with `failures` (an exception per attempt), then recover. */
async function waiting(failures: Error[] = []) {
  const real = tab(freshFactory());
  const db = mockConnection(() => {
    if (failures.length > 0)
      return Promise.reject(failures.shift() ?? new Error("no failure queued"));
    return rawDb(real);
  });
  // The rows the app writes through `db` land in the diagnostics database that the test reads through `real`.
  useDiagnosticsDatabase(db, diagnosticsDatabase(real));
  const transport = vi.fn<typeof fetch>(() => Promise.resolve(Response.json(roster)));
  const app = new AppState();
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- only settleKit's dependencies are needed
  app.account = {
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
  await seedCurrentAccount(real, device, accountId);
  const finish = vi.fn<() => Promise<void>>(() => Promise.resolve());
  return { app, db: real, finish, job: { key: kitKey, finish }, transport };
}

test("a lost storage connection ends the wait with the exception, not a result, and keeps the job", async () => {
  const lost = new DOMException("Connection to Indexed Database server lost.", "UnknownError");
  const { app, db, finish, job } = await waiting([lost]);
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
  const { app, db, job } = await waiting([new DOMException(secret, "UnknownError")]);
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
