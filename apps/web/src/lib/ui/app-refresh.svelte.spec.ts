// oxlint-disable import/max-dependencies -- the page state is checked with its real API client and log wrapper
import { expect, test, vi } from "vite-plus/test";
import { currentSyncRules, type DeviceList } from "@rime/api-types";
import { SyncRulesMismatch } from "../api/error.ts";
import { ApiClient } from "../api/index.ts";
import { serverInfo } from "../api/test-support.ts";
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
import * as membership from "./membership.ts";
import { namingNewerRules, type PermissionLog } from "../sync/index.ts";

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

/** 表示のための取り直しの試験（UI-S5b 11.2・直し 1 の F2）: 本物の `AppState.refresh` の、代入の前の照合。 */
async function refreshing(answer: DeviceList, expected?: string, live?: () => boolean) {
  const db = tab(freshFactory());
  const transport = vi.fn<typeof fetch>(() => Promise.resolve(Response.json(answer)));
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
  const kept = { ...roster, devices: [] };
  app.list = kept;
  try {
    await seedCurrentAccount(db, device, accountId);
    const result = await app.refresh(expected, live);
    return { result, list: app.list, kept };
  } finally {
    db.close();
  }
}

test("with an expected account, a roster for another account is not assigned (UI-S5b 11.2)", async () => {
  const other = { ...roster, account_id: hex(9) };
  const { result, list, kept } = await refreshing(other, accountId);
  expect(result).toBeUndefined();
  expect(list).toBe(kept);
  // 期待のアカウントを渡さない呼び出しは今のまま代入する。
  const plain = await refreshing(other);
  expect(plain.list).toEqual(other);
});

test("a refresh whose attempt has retired is not assigned (UI-S5b fix 1 F2)", async () => {
  const { result, list, kept } = await refreshing(roster, accountId, () => false);
  expect(result).toBeUndefined();
  expect(list).toBe(kept);
  const live = await refreshing(roster, accountId, () => true);
  expect(live.list).toEqual(roster);
});

test("a refresh that retires during roster processing cannot assign the list (L133)", async () => {
  const live = vi.fn<() => boolean>().mockReturnValueOnce(true).mockReturnValue(false);
  const { result, list, kept } = await refreshing(roster, accountId, live);
  expect(result).toBeUndefined();
  expect(list).toBe(kept);
  expect(live).toHaveBeenCalledTimes(2);
});

test("a membership refresh displays confirmed rules mismatch even when the old log is readable", async () => {
  const app = new AppState();
  const api = new ApiClient(origin, 2);
  const reread = vi.fn<Account["log"]["catchUp"]>();
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- only refreshMembership's dependencies are needed
  app.account = {
    accountId,
    key: { publicKey: device },
    api,
    log: { diagnostic: () => {}, catchUp: reread },
  } as unknown as Account;
  app.list = roster;
  const failure = new SyncRulesMismatch();
  const publish = vi.spyOn(membership, "syncMembership").mockRejectedValueOnce(failure);
  try {
    await expect(app.refreshMembership(roster)).rejects.toBe(failure);
    expect(app.permissionFailure).toBe(
      "Rime が新しくなりました。この画面を読み込み直すか、Rime を終了して開き直すと、更新が終わります。",
    );
    expect(reread).not.toHaveBeenCalled();
  } finally {
    publish.mockRestore();
  }
});

test.each([
  {
    rules: hex(9),
    reason: "rules_mismatch",
    text: "Rime が新しくなりました。この画面を読み込み直すか、Rime を終了して開き直すと、更新が終わります。",
  },
  {
    rules: currentSyncRules().rules_id,
    reason: "verification",
    text: "アプリの許可を確認できなかったため、署名と設定の変更を止めています。接続を確認して、もう一度お試しください。",
  },
])(
  "a page that cannot verify the log reports $reason when the server announces $rules",
  async ({ rules, reason, text }) => {
    const app = new AppState();
    const api = new ApiClient(origin, 2, undefined, () =>
      Promise.resolve(Response.json({ ...serverInfo(2), rules_id: rules })),
    );
    const unreadable: Pick<PermissionLog, "catchUp" | "diagnostic"> = {
      diagnostic: () => ({ origin, accountId, protocol: 2, reason: "verification", at: 0 }),
      catchUp: () => Promise.resolve({ result: "unavailable", reason: "verification" }),
    };
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- only refreshMembership's dependencies are needed
    const log = namingNewerRules(unreadable as PermissionLog, api);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- only refreshMembership's dependencies are needed
    app.account = { accountId, key: { publicKey: device }, api, log } as unknown as Account;
    app.list = roster;
    const failure = new Error("unreadable");
    const publish = vi.spyOn(membership, "syncMembership").mockRejectedValueOnce(failure);
    try {
      await expect(app.refreshMembership(roster)).rejects.toBe(failure);
      expect(app.permissionDiagnostic?.reason).toBe(reason);
      expect(app.permissionFailure).toBe(text);
    } finally {
      publish.mockRestore();
    }
  },
);
