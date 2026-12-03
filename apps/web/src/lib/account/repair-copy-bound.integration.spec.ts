// oxlint-disable typescript/no-unsafe-type-assertion, import/max-dependencies, eslint/max-lines, eslint/max-lines-per-function, eslint/max-statements, eslint/no-await-in-loop, vitest/no-conditional-in-test, vitest/no-standalone-expect -- One real incident is shared by the ordered cases (built in beforeAll); responses are rewritten as the server's own JSON.
// F9 R-b 追補 5（docs/i6-log-repair.md の「権限と一回性」、結合試験 t374 の F4）: 設定の写しを、この端末が確かめた
// 最新の復旧の ID（越えた公開済みの復旧の H+1）に束縛する。本物のサーバ・製品の Web/WASM で、T の外のブラウザ
// （second）が H+1 を越えた後に、次の写しが HTTP も追記も進めないことを確かめる。
// - F9 の前に作った写し（P までに作り、開始の要求を失った写し）と、その再送。
// - 範囲 X〜H の書き手が作った写しを模した保存（X〜H の仮記録を指す写し、偽の ID、今の head を知る provisional）。
// - L78 の probe（F4）: H+1 の後に作った ID の無い写し。
// 最新の復旧の ID を持つ写しは、今のまま一回だけ送って確定する（main より悪くしない）。
import { afterAll, beforeAll, expect, test, vi } from "vite-plus/test";
import type { SyncHead, SyncRecords } from "@rime/api-types";
import { ApiClient, opId } from "../api/index.ts";
import { loadPairingIdentity, type Connection } from "../storage/index.ts";
import { openPermissionLog } from "../sync/index.ts";
import { LogStore, type LocalLog } from "../sync/store.ts";
import { append } from "../ui/client-settings.ts";
import { freshFactory, tab } from "../storage/test-support.ts";
import { encode } from "../sync/wire.ts";
import type { Account } from "../ui/account-flow.ts";
import { ApprovalRepaired } from "../ui/client-reapproval.ts";
import {
  approveClient,
  continueApproval,
  listClients,
  loadPending,
  reapprovalOutcome,
  resumeApprovals,
  type ClientSettings,
  type PendingApproval,
} from "../ui/clients.ts";
import { browser, registerOwner, stubStorage } from "../ui/flow-support.ts";
import { syncMembership } from "../ui/membership.ts";
import { settingsOf } from "../ui/session-support.ts";
import { available, launchDeviceServer, requestUrl } from "./integration-support.ts";
import { openCurrentDevice } from "./pairing-state.ts";
import { RecoveryBrowser } from "./recovery.ts";
import { RecoveryKit } from "./recovery-kit.ts";
import { rewriting, runRepair, savedRow } from "./repair-reread.integration-support.ts";
import type { DeviceKey } from "./wasm.ts";
import {
  addSecondBrowser,
  appendMarked,
  createKit,
  headAfter,
  kitOrigin,
  kitWasm,
  type Server,
} from "./repair.integration-support.ts";

interface World {
  server: Server;
  owner: Account;
  /** T の外の正直なブラウザ（X で止まり、H+1 を越える）。 */
  second: Account;
  /** F9 の前に second が作った写し（開始の要求を失った http の段階）と、その保存の生の値。 */
  before: { copy: PendingApproval; key: string; raw: string };
  /** F9 の前の second の保存済みの行（P）。 */
  previousRow: LocalLog;
  /** 復旧の後に残るキットのファイル。 */
  remaining: Uint8Array;
  resumed: Uint8Array;
  /** X〜H の書き手が書いた仮記録（範囲の中。H+1 は採らない）。 */
  attacker: { client: string; operationId: string; seq: number };
  x: SyncHead;
  h: SyncHead;
  published: SyncHead;
  close: () => void;
  /** 試験の中で開いた DB（後で閉じる）。 */
  dbs: Connection[];
}

let world: World | undefined;

function required(): World {
  if (world === undefined) throw new Error("the published repair was not prepared");
  return world;
}

const wide = { signKinds: [1, 7], crypto: [] };
const copyKey = (accountId: string, operationId: string) =>
  `rime.settings-approval/2/${accountId}/${operationId}`;

/** 写しを作り・再開する端末（second、4.7 の受け手）。 */
interface Device {
  key: DeviceKey;
  settings: ClientSettings;
}

const deviceOf = (account: Account): Device => ({
  key: account.key,
  settings: settingsOf(account),
});

/** 開始の要求を数える（`drop` なら届けない）端末の設定。 */
function counting(server: Server, device: Device, drop = false) {
  const starts: string[] = [];
  const api = new ApiClient(server.publicOrigin, 2, device.key, (input, options) => {
    if (new URL(requestUrl(input)).pathname === "/v1/sessions" && options?.method === "POST") {
      starts.push(requestUrl(input));
      if (drop) return Promise.reject(new Error("fixture: session start lost before delivery"));
    }
    return server.forward(input, options);
  });
  const settings: ClientSettings = { ...device.settings, api };
  return { settings, starts };
}

/** API 2 の接続（承認・セッションの開始・確定）。`connectClient` と同じ手順を、任意の端末の設定で。 */
async function connect(settings: ClientSettings, client: string): Promise<void> {
  const operationId = opId();
  await append(settings, {
    kind: "approve_session",
    client,
    operationId,
    expectedGeneration: 0,
    effect: { kind: "reauthorize", permissionsV2: { signKinds: [1], crypto: [] } },
  });
  await settings.api.request("POST", "/v1/sessions", {
    op_id: operationId,
    account_id: settings.accountId,
    client_key: client,
    expected_generation: 0,
  });
  await append(settings, { kind: "confirm_session", operationId });
}

async function headOf(device: Device): Promise<SyncHead> {
  const page = await device.settings.api.request<{ head: SyncHead }>(
    "GET",
    "/v1/sync/records/after/0",
  );
  return page.head;
}

async function freshClient(): Promise<string> {
  const key = (await kitWasm()).DeviceKey.generate();
  const client = key.publicKey;
  key.free();
  return client;
}

/** 新しいアプリを second で接続し、kind 7 を加える承認を、開始の要求を失わせて写しにする。 */
async function lostStart(server: Server, device: Device): Promise<PendingApproval> {
  const client = await freshClient();
  await connect(device.settings, client);
  const { settings, starts } = counting(server, device, true);
  const row = (await listClients(settings)).find((entry) => entry.client === client);
  if (row?.session === undefined) throw new Error("no control session");
  await expect(
    approveClient(settings, client, "reauthorize", wide, {
      basis: row.startBasis,
      generation: row.session.generation,
    }),
  ).rejects.toBeDefined();
  expect(starts.length).toBeGreaterThan(0);
  const copy = loadPending(settings).find((entry) => entry.client === client);
  if (copy === undefined) throw new Error("no settings copy");
  expect(copy.stage).toBe("http");
  return copy;
}

/** 写しの再開を一件ずつ。送った開始の要求、ログの head の動き、写しの残り、結果を返す。 */
async function resumeOnce(server: Server, device: Device) {
  const { settings, starts } = counting(server, device);
  const headBefore = await headOf(device);
  const failures: unknown[] = [];
  const resumed = await resumeApprovals(settings, (_, failure) => {
    failures.push(failure);
  }).then(
    (count) => count,
    (cause: unknown) => cause,
  );
  return {
    resumed,
    failures,
    starts: starts.length,
    moved: (await headOf(device)).seq !== headBefore.seq,
    left: loadPending(settings).length,
  };
}

async function grantsOf(device: Device, client: string) {
  return (await listClients(device.settings)).find((entry) => entry.client === client)
    ?.permissionsV2;
}

beforeAll(async () => {
  if (!available) return;
  const server = await launchDeviceServer(2, kitOrigin, { RIME_JOB_PROTOCOL: "shared" });
  stubStorage();
  const runtime = { ...(await browser(server)), protocol: 2 as const };
  const owner = await registerOwner(server, 0, runtime);
  const second = await addSecondBrowser(server, owner);
  const used = await createKit(server, owner, "used.rime");
  // 復旧の後に残るキット（作成時のアンカーは X より前。R-c で H+1 を越えて、4.7 で新しいブラウザを登録する）。
  const remaining = await createKit(server, owner, "remaining.rime");
  // 4.7 の公開の後に行の保存だけが失敗する試験のための、もう一つの残るキット。
  const resumed = await createKit(server, owner, "resumed.rime");
  await syncMembership(owner);

  // F9 の前（P まで）: second が承認を準備し、開始の要求を失った写しを保存する。
  const copy = await lostStart(server, deviceOf(second));
  const key = copyKey(second.accountId, copy.operationId);
  const raw = localStorage.getItem(key);
  if (raw === null) throw new Error("no stored copy");
  expect(copy.repair).toBeUndefined();
  expect((await second.log.catchUp()).result).toBe("current");
  const previousRow = await savedRow(second);
  const previous = previousRow.head;

  // X: 公開部が正当で読めない記録。続けて、範囲の書き手が仮記録（approve_session）を書く。
  await appendMarked(owner, previous, Uint8Array.of(0x7b));
  const x = await headAfter(owner);
  const attacker = { client: await freshClient(), operationId: opId(), seq: x.seq + 1 };
  await appendMarked(
    owner,
    x,
    encode({
      kind: "approve_session",
      client: attacker.client,
      operationId: attacker.operationId,
      expectedGeneration: 0,
      effect: { kind: "reauthorize", permissionsV2: wide },
    }),
  );
  const h = await headAfter(owner);
  expect(h.seq).toBe(attacker.seq);
  expect(await second.log.catchUp()).toEqual({ result: "unavailable", reason: "verification" });

  const kitDb = tab(freshFactory());
  const { published, n } = await runRepair(server, used, kitDb);
  expect(published.seq).toBe(h.seq + 1);
  world = {
    server,
    owner,
    second,
    before: { copy, key, raw },
    previousRow,
    remaining,
    resumed,
    attacker,
    x,
    h,
    published,
    dbs: [],
    close: () => {
      n.key.free();
      n.db.close();
      kitDb.close();
      runtime.db.close();
    },
  };
}, 240_000);

afterAll(async () => {
  vi.unstubAllGlobals();
  const current = world;
  if (current === undefined) return;
  current.owner.key.free();
  current.second.key.free();
  current.close();
  for (const db of current.dbs) db.close();
  await current.server.close();
});

test.skipIf(!available)(
  "the T-outside browser crosses H+1 and takes it as the latest repair ID of its log",
  async () => {
    const { second, published } = required();
    const after = await second.log.catchUp();
    if (after.result !== "current") throw new Error("T-outside did not resume");
    expect(after.snapshot.repair).toEqual(published);
    expect((await savedRow(second)).repair).toEqual(published);
  },
  80_000,
);

test.skipIf(!available)(
  "a copy made before F9 neither starts nor writes after H+1, also when it is saved again",
  async () => {
    const { server, second, before } = required();
    // 保存から再開する。
    const first = await resumeOnce(server, deviceOf(second));
    expect(first).toMatchObject({ starts: 0, moved: false, left: 0 });
    expect(first.resumed).toBeInstanceOf(ApprovalRepaired);
    expect(first.failures).toEqual([expect.any(ApprovalRepaired)]);
    expect(await reapprovalOutcome(settingsOf(second), before.copy, first.failures[0])).toBe(
      "repaired",
    );
    // 古いタブや保存の戻りが同じ写しを書き直しても（再送）、同じく進まない。
    localStorage.setItem(before.key, before.raw);
    const again = await resumeOnce(server, deviceOf(second));
    expect(again).toMatchObject({ starts: 0, moved: false, left: 0 });
    expect(again.resumed).toBeInstanceOf(ApprovalRepaired);
    // ページのメモリの写しから続けても、同じ。照合しても書き戻さない。
    const { settings, starts } = counting(server, deviceOf(second));
    await expect(continueApproval(settings, before.copy)).rejects.toBeInstanceOf(ApprovalRepaired);
    expect(await reapprovalOutcome(settings, before.copy)).toBe("repaired");
    expect(starts).toEqual([]);
    expect(loadPending(settings)).toEqual([]);
    expect((await grantsOf(deviceOf(second), before.copy.client))?.signKinds ?? []).not.toContain(
      7,
    );
  },
  80_000,
);

test.skipIf(!available)(
  "copies imitating a writer of X..H neither start nor write after H+1",
  async () => {
    const { server, second, attacker, x, h } = required();
    const snapshot = await second.log.catchUp();
    if (snapshot.result !== "current") throw new Error("T-outside did not resume");
    const latest = snapshot.snapshot.head;
    const base = {
      v: 2,
      operationId: attacker.operationId,
      accountId: second.accountId,
      signerKey: second.identity.signer.groupKey,
      // 公開の値なので、範囲の書き手も写しに入れられる。
      deviceKey: second.key.publicKey,
      client: attacker.client,
      expectedGeneration: 0,
      kind: "reauthorize",
      permissions: wide,
      startBy: second.api.now() + 3600,
    } as const;
    const imitations: Record<string, PendingApproval> = {
      // X〜H の仮記録を指す、ID の無い http・confirm の写し。
      http: { ...base, stage: "http", provisionalSeq: attacker.seq, provisionalFrom: "append" },
      confirm: {
        ...base,
        stage: "confirm",
        provisionalSeq: attacker.seq,
        provisionalFrom: "append",
      },
      // 範囲の位置を ID と偽る写し。
      forgedX: {
        ...base,
        stage: "http",
        provisionalSeq: attacker.seq,
        provisionalFrom: "append",
        repair: x,
      },
      forgedH: {
        ...base,
        stage: "confirm",
        provisionalSeq: attacker.seq,
        provisionalFrom: "append",
        repair: h,
      },
      // 今の head を知っていても（仮記録の書き直し＝仮の許可の段階）、ID が無ければ進まない。
      provisional: { ...base, operationId: opId(), stage: "provisional", sentHead: latest },
    };
    for (const [name, copy] of Object.entries(imitations)) {
      localStorage.setItem(copyKey(second.accountId, copy.operationId), JSON.stringify(copy));
      const result = await resumeOnce(server, deviceOf(second));
      const { starts, moved, left } = result;
      expect({ name, starts, moved, left }).toEqual({ name, starts: 0, moved: false, left: 0 });
      expect(result.failures).toEqual([expect.any(ApprovalRepaired)]);
    }
    expect(await grantsOf(deviceOf(second), attacker.client)).toBeUndefined();
  },
  120_000,
);

test.skipIf(!available)(
  "F9 L78 probe: a settings copy without the latest repair ID does not advance after H+1",
  async () => {
    const { server, second, published } = required();
    const after = await second.log.catchUp();
    if (after.result !== "current") throw new Error("T-outside did not resume");
    expect(after.snapshot.head.seq).toBeGreaterThanOrEqual(published.seq);

    // 製品が H+1 の後に作る写しは、最新の復旧の ID を持つ。
    const made = await lostStart(server, deviceOf(second));
    expect(made.repair).toEqual(published);
    // F4 の写し（直す前の製品が作った、ID の欄の無い写し）に戻す。
    const { repair: _repair, ...stripped } = made;
    expect(Object.keys(stripped).toSorted()).toEqual([
      "accountId",
      "client",
      "deviceKey",
      "expectedGeneration",
      "kind",
      "operationId",
      "permissions",
      "provisionalFrom",
      "provisionalSeq",
      "signerKey",
      "stage",
      "startBy",
      "v",
    ]);
    localStorage.setItem(copyKey(second.accountId, made.operationId), JSON.stringify(stripped));
    const result = await resumeOnce(server, deviceOf(second));
    expect(result).toMatchObject({ starts: 0, moved: false, left: 0 });
    expect(result.resumed).toBeInstanceOf(ApprovalRepaired);
    expect(await reapprovalOutcome(settingsOf(second), stripped, result.failures[0])).toBe(
      "repaired",
    );
    expect((await grantsOf(deviceOf(second), made.client))?.signKinds ?? []).not.toContain(7);
  },
  80_000,
);

test.skipIf(!available)(
  "a copy bound to the latest repair still starts once and confirms after H+1",
  async () => {
    const { server, second, published } = required();
    const made = await lostStart(server, deviceOf(second));
    expect(made.repair).toEqual(published);
    const result = await resumeOnce(server, deviceOf(second));
    expect(result).toMatchObject({ resumed: 1, starts: 1, moved: true, left: 0 });
    expect(await reapprovalOutcome(settingsOf(second), made)).toBe("reapproved");
    expect(await grantsOf(deviceOf(second), made.client)).toMatchObject(wide);
    // 同じ写しをもう一度再開しても、送らない（写しは片付いている）。
    const again = await resumeOnce(server, deviceOf(second));
    expect(again).toMatchObject({ resumed: 0, starts: 0, moved: false, left: 0 });
  },
  80_000,
);

test.skipIf(!available)(
  "a 4.7 browser keeps the kit's crossed repair as its latest repair ID across a restart, refuses an ID-less copy and advances a bound one",
  async () => {
    const { server, published, remaining, dbs } = required();
    const wasm = await kitWasm();
    const kitDb = tab(freshFactory());
    const web = tab(freshFactory());
    dbs.push(kitDb, web);
    const kit = await RecoveryKit.open(
      wasm,
      kitDb,
      server.publicOrigin,
      remaining,
      server.forward,
      undefined,
      2,
    );
    const recovered = await RecoveryBrowser.open(
      wasm,
      web,
      server.publicOrigin,
      true,
      server.forward,
      undefined,
      2,
    );
    try {
      await kit.offer(recovered.recipient());
      await recovered.activate();
      const capsule = await kit.handoff();
      // キットが越えた H+1 は、offer に封入したアンカーの位置と同じ。
      expect(capsule.repair).toEqual(published);
      // アンカーと食い違う復旧は採らない（受け取りを止める）。
      await expect(
        recovered.stage({ ...capsule, repair: { ...published, hash: "00".repeat(32) } }),
      ).rejects.toBeDefined();
      await recovered.stage(capsule);
      await kit.retire(capsule.head);
      expect(await recovered.complete()).toBe(true);
      await recovered.release();
    } finally {
      kit.free();
      recovered.free();
    }

    // 再起動: 同じ IndexedDB から鍵と識別を読み直し、新しい権限ログを開く。
    const key = await openCurrentDevice(wasm, web);
    const identity = await loadPairingIdentity(web, server.publicOrigin, key.publicKey);
    if (!identity) throw new Error("no identity");
    const api = new ApiClient(server.publicOrigin, 2, key, server.forward);
    const log = openPermissionLog({
      wasm,
      api,
      db: web,
      key,
      accountId: identity.accountId,
      anchor: identity.anchor,
      signerKey: identity.signer.groupKey,
    });
    const after = await log.catchUp();
    if (after.result !== "current") throw new Error("the 4.7 browser cannot read its log");
    expect(after.snapshot.repair).toEqual(published);
    const device: Device = {
      key,
      settings: { api, log, accountId: identity.accountId, signerKey: identity.signer.groupKey },
    };
    try {
      const made = await lostStart(server, device);
      expect(made.repair).toEqual(published);
      // ID の欄の無い写しは進まない。
      const { repair: _repair, ...stripped } = made;
      localStorage.setItem(copyKey(identity.accountId, made.operationId), JSON.stringify(stripped));
      const refused = await resumeOnce(server, device);
      expect(refused).toMatchObject({ starts: 0, moved: false, left: 0 });
      expect(refused.resumed).toBeInstanceOf(ApprovalRepaired);
      expect((await grantsOf(device, made.client))?.signKinds ?? []).not.toContain(7);
      // 同じ ID の新しい写しは、一回だけ送って確定する。
      const bound = await lostStart(server, device);
      expect(bound.repair).toEqual(published);
      const advanced = await resumeOnce(server, device);
      expect(advanced).toMatchObject({ resumed: 1, starts: 1, moved: true, left: 0 });
      expect(await grantsOf(device, bound.client)).toMatchObject(wide);
    } finally {
      key.free();
    }
  },
  240_000,
);

test.skipIf(!available)(
  "an append whose final reread crosses a repair sends nothing from the older row and reports behind",
  async () => {
    const { server, second, previousRow, published } = required();
    const store = new LogStore({
      db: second.rt.db,
      origin: second.api.origin,
      accountId: second.accountId,
      deviceKey: second.key.publicKey,
    });
    // second の保存を F9 の前の行（P）に戻し、読み取りでは P までしか見せない。
    const saved = await store.read();
    expect(await store.save(saved?.head, structuredClone(previousRow))).toBe(true);
    let hide = true;
    const posts: string[] = [];
    const { fetcher: hiding } = rewriting(server, (path, body) => {
      if (!hide || !path.startsWith("/v1/sync/records/after/")) return body;
      const page = body as SyncRecords;
      const limit = previousRow.head.seq;
      return {
        records: page.records.filter(
          (entry) => (entry.kind === "record" ? entry.record.header : entry.header).seq <= limit,
        ),
        head: page.head.seq > limit ? previousRow.head : page.head,
      };
    });
    const api = new ApiClient(server.publicOrigin, 2, second.key, (input, init) => {
      const path = new URL(requestUrl(input)).pathname;
      if (path === "/v1/sync/records" && init?.method === "POST") posts.push(path);
      return hiding(input, init);
    });
    const log = openPermissionLog({
      wasm: await kitWasm(),
      api,
      db: second.rt.db,
      key: second.key,
      accountId: second.accountId,
      anchor: second.identity.anchor,
      signerKey: second.identity.signer.groupKey,
    });
    const before = await log.catchUp();
    if (before.result !== "current") throw new Error("second cannot read up to P");
    expect(before.snapshot.head).toEqual(previousRow.head);
    expect(before.snapshot.repair).toBeUndefined();
    // UI の読み取りの後、追記の直前の読み直しで、公開済みの H+1 を越える。
    hide = false;
    const reply = await log.appendDecision(before.snapshot, {
      kind: "cancel_session",
      operationId: opId(),
    });
    expect(reply.result).toBe("behind");
    expect(posts).toEqual([]);
    const now = await log.catchUp();
    if (now.result !== "current") throw new Error("second did not cross H+1");
    expect(now.snapshot.repair).toEqual(published);
  },
  120_000,
);

test.skipIf(!available)(
  "a 4.7 browser whose first save after its publication fails keeps the crossed repair after reopening",
  async () => {
    const { server, published, resumed, dbs } = required();
    const wasm = await kitWasm();
    const kitDb = tab(freshFactory());
    const web = tab(freshFactory());
    dbs.push(kitDb, web);
    // 受け手の世代の公開（POST /v1/sync/epochs）が確定した後の、最初の行の保存だけを失敗させる。
    let publishedEpoch = false;
    const fetcher: typeof fetch = async (input, init) => {
      const response = await server.forward(input, init);
      if (
        new URL(requestUrl(input)).pathname === "/v1/sync/epochs" &&
        init?.method === "POST" &&
        response.ok
      )
        publishedEpoch = true;
      return response;
    };
    // oxlint-disable-next-line typescript/unbound-method -- reapplied to the same store below
    const save = LogStore.prototype.save;
    let failed = 0;
    const failing = vi.spyOn(LogStore.prototype, "save").mockImplementation(function (
      this: LogStore,
      before,
      next,
    ) {
      if (publishedEpoch && failed === 0) {
        failed += 1;
        return Promise.resolve(false);
      }
      return save.call(this, before, next);
    });
    const kit = await RecoveryKit.open(
      wasm,
      kitDb,
      server.publicOrigin,
      resumed,
      server.forward,
      undefined,
      2,
    );
    let first: RecoveryBrowser | undefined = await RecoveryBrowser.open(
      wasm,
      web,
      server.publicOrigin,
      true,
      fetcher,
      undefined,
      2,
    );
    try {
      await kit.offer(first.recipient());
      await first.activate();
      const capsule = await kit.handoff();
      expect(capsule.repair).toEqual(published);
      await first.stage(capsule);
      await kit.retire(capsule.head);
      await expect(first.complete()).rejects.toBeDefined();
      expect(failed).toBe(1);
      await first.release();
      first.free();
      first = undefined;
      // 開き直して、確定済みの checkpoint の読み直しから完了する。
      failing.mockRestore();
      const reopened = await RecoveryBrowser.open(
        wasm,
        web,
        server.publicOrigin,
        false,
        server.forward,
        undefined,
        2,
      );
      try {
        expect(await reopened.completeIfRevoked()).toBe(true);
        await reopened.release();
      } finally {
        reopened.free();
      }
    } finally {
      failing.mockRestore();
      kit.free();
      first?.free();
    }
    const key = await openCurrentDevice(wasm, web);
    try {
      const identity = await loadPairingIdentity(web, server.publicOrigin, key.publicKey);
      if (!identity) throw new Error("no identity");
      const log = openPermissionLog({
        wasm,
        api: new ApiClient(server.publicOrigin, 2, key, server.forward),
        db: web,
        key,
        accountId: identity.accountId,
        anchor: identity.anchor,
        signerKey: identity.signer.groupKey,
      });
      const after = await log.catchUp();
      if (after.result !== "current")
        throw new Error("the reopened 4.7 browser cannot read its log");
      expect(after.snapshot.repair).toEqual(published);
    } finally {
      key.free();
    }
  },
  240_000,
);
