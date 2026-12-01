import { expect, test, vi } from "vite-plus/test";
import type { DeviceList } from "@rime/api-types";
import { ApiClient } from "../api/index.ts";
import {
  approvalFixtureOrigin as origin,
  seedCurrentAccount,
} from "../storage/test-job-support.ts";
import {
  freshFactory,
  hex,
  snapshotStorage,
  tab,
  withPatchedStore,
} from "../storage/test-support.ts";
import type { Account } from "./account-flow.ts";
import { AppState } from "./app.svelte.ts";

const accountId = hex(1);
const device = hex(2);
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
      pairs: [{ pair_id: hex(5), purpose: "user", state: "revoked", device_share: `02${hex(6)}` }],
    },
  ],
};

test("the page displays a fetched roster when writing a revoked pair fails", async () => {
  const db = tab(freshFactory());
  const transport = vi.fn<typeof fetch>(() => Promise.resolve(Response.json(roster)));
  const app = new AppState();
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- only refresh's dependencies are needed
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
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    await seedCurrentAccount(db, device, accountId);
    const before = await snapshotStorage(db);
    await withPatchedStore(
      "put",
      () => {
        throw new DOMException("test failure", "QuotaExceededError");
      },
      async () => {
        await expect(app.refresh()).resolves.toEqual(roster);
      },
    );
    expect(app.list).toEqual(roster);
    expect(app.failure).toBe("");
    expect(warning).toHaveBeenCalledExactlyOnceWith("Could not save revoked device pairs");
    expect(transport).toHaveBeenCalledOnce();
    expect(await snapshotStorage(db)).toEqual(before);
  } finally {
    warning.mockRestore();
    db.close();
  }
});
