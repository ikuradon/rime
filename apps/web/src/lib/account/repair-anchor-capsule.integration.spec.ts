// oxlint-disable typescript/no-unsafe-type-assertion, import/max-dependencies, eslint/max-lines, eslint/max-lines-per-function, eslint/max-statements, eslint/no-await-in-loop, vitest/no-conditional-in-test, vitest/no-standalone-expect -- Real incidents are shared by the ordered cases (built in beforeAll); responses are rewritten as the server's own JSON.
// L149（docs/i6-log-repair.md の 4.7 と「権限と一回性」）: 4.7 の受け手のアンカーが公開済みの復旧の H+1 で、capsule に
// repair の欄が無いとき（アンカーの後から読むキット: 復旧の後に 4.7 で受けた端末が作ったキットとその子孫のキット、
// 欄の無い旧い版のキット画面）、受け手はアンカーの位置の checkpoint を core の repairAtHead で検証し、その H+1 を
// 最新の復旧の ID として行に残す。普通のアンカーは今のまま（ID 無しで完了）。検証できなければ ID を補わず完了しない。
// 本物のサーバ・製品の Web/WASM で確かめる。最後に、二つの復旧をまたぐ写し（#172 ゲートの G7）。
import { afterAll, beforeAll, expect, test, vi } from "vite-plus/test";
import type { SyncHead, SyncRecords } from "@rime/api-types";
import { ApiClient, opId } from "../api/index.ts";
import { loadPairingIdentity, type Connection } from "../storage/index.ts";
import type { RecoveryCapsule } from "../sync/recovery-capsule.ts";
import { LogStore } from "../sync/store.ts";
import { freshFactory, tab } from "../storage/test-support.ts";
import { append } from "../ui/client-settings.ts";
import { ApprovalRepaired } from "../ui/client-reapproval.ts";
import {
  approveClient,
  listClients,
  loadPending,
  resumeApprovals,
  type ClientSettings,
  type PendingApproval,
} from "../ui/clients.ts";
import { openAccount, type Account } from "../ui/account-flow.ts";
import { browser, registerOwner, stubStorage } from "../ui/flow-support.ts";
import { syncMembership } from "../ui/membership.ts";
import type { AppWasm } from "../ui/runtime.ts";
import { settingsOf } from "../ui/session-support.ts";
import { available, launchDeviceServer, requestUrl } from "./integration-support.ts";
import { openCurrentDevice } from "./pairing-state.ts";
import { decode, encode } from "./protocol.ts";
import { RecoveryBrowser } from "./recovery.ts";
import { RecoveryKit } from "./recovery-kit.ts";
import type { DeviceKey } from "./wasm.ts";
import {
  headOfAnchor,
  rewriting,
  runRepair,
  savedRow,
} from "./repair-reread.integration-support.ts";
import {
  addSecondBrowser,
  appendMarked,
  createKit,
  headAfter,
  kitOrigin,
  kitWasm,
  v2,
  type Server,
} from "./repair.integration-support.ts";

interface Plain {
  server: Server;
  /** 作成時のアンカーが最初の端末のアンカー（位置 0）のキット。 */
  first: Uint8Array;
  /** アンカーを、普通の checkpoint（位置 > 0、復旧版でない）に置いたキット。 */
  later: Uint8Array;
  ordinary: SyncHead;
}

interface Repaired {
  server: Server;
  owner: Account;
  /** T の外の正直なブラウザ（復旧を越え続ける。G7 の写しを作る）。 */
  second: Account;
  published: SyncHead;
  /** 一回目の復旧の N（二回目の X を書く）。 */
  n: { key: DeviceKey };
  /** 復旧の後に残るキット（作成時のアンカーは X より前。R-c で H+1 を越える）。 */
  kits: { older: Uint8Array; tampered: Uint8Array; chain: Uint8Array; repair2: Uint8Array };
}

let plain: Plain | undefined;
let repaired: Repaired | undefined;
const dbs: Connection[] = [];
const closers: (() => Promise<void> | void)[] = [];

function requiredPlain(): Plain {
  if (plain === undefined) throw new Error("the plain account was not prepared");
  return plain;
}

function requiredRepaired(): Repaired {
  if (repaired === undefined) throw new Error("the published repair was not prepared");
  return repaired;
}

function freshDb(): Connection {
  const db = tab(freshFactory());
  dbs.push(db);
  return db;
}

/** キットのファイルの作成時のアンカーを置き換える（試験だけ。キットは自分で読み直す）。 */
function withAnchor(file: Uint8Array, anchor: Uint8Array): Uint8Array {
  const json = JSON.parse(new TextDecoder().decode(file)) as Record<string, unknown>;
  return new TextEncoder().encode(JSON.stringify({ ...json, anchor: encode(anchor) }));
}

function kitAnchor(file: Uint8Array): Uint8Array {
  const json = JSON.parse(new TextDecoder().decode(file)) as { anchor: string };
  return decode(json.anchor);
}

interface Recovery {
  /** 受け手（新しいブラウザ）の IndexedDB。 */
  web: Connection;
  /** キットが handoff した capsule（`adjust` の前）。 */
  capsule: RecoveryCapsule;
}

/**
 * 4.7: キットのファイルで新しいブラウザを登録し、引継ぎ・キットの失効・完了まで。`adjust` は受け手に渡す capsule を
 * 変える（旧い版のキット画面を模す）。`fetcher` は受け手の通信。
 */
async function recover(
  server: Server,
  file: Uint8Array,
  options: { adjust?: (capsule: RecoveryCapsule) => RecoveryCapsule; fetcher?: typeof fetch } = {},
): Promise<Recovery> {
  const wasm = await kitWasm();
  const kitDb = freshDb();
  const web = freshDb();
  const kit = await RecoveryKit.open(
    wasm,
    kitDb,
    server.publicOrigin,
    file,
    server.forward,
    undefined,
    2,
  );
  const recovered = await RecoveryBrowser.open(
    wasm,
    web,
    server.publicOrigin,
    true,
    options.fetcher ?? server.forward,
    undefined,
    2,
  );
  try {
    await kit.offer(recovered.recipient());
    await recovered.activate();
    const capsule = await kit.handoff();
    await recovered.stage(options.adjust?.(capsule) ?? capsule);
    await kit.retire(capsule.head);
    expect(await recovered.complete()).toBe(true);
    await recovered.release();
    return { web, capsule };
  } finally {
    kit.free();
    recovered.free();
  }
}

/** 受け手を開き直して（再起動）、新しい権限ログで読んだスナップショットの最新の復旧の ID と、アカウント。 */
async function reopen(server: Server, web: Connection) {
  const wasm = (await kitWasm()) as unknown as AppWasm;
  const key = await openCurrentDevice(wasm, web);
  const identity = await loadPairingIdentity(web, server.publicOrigin, key.publicKey);
  if (!identity) throw new Error("no identity");
  const rt = {
    wasm,
    db: web,
    origin: server.publicOrigin,
    transport: server.forward,
    protocol: 2 as const,
  };
  const account = await openAccount(rt, key, identity.accountId);
  closers.push(() => {
    key.free();
  });
  const after = await account.log.catchUp();
  if (after.result !== "current") throw new Error(`the 4.7 browser cannot read: ${after.result}`);
  return { account, repair: after.snapshot.repair, anchor: identity.anchor };
}

async function storedRepair(server: Server, web: Connection, deviceKey: string) {
  const identity = await loadPairingIdentity(web, server.publicOrigin, deviceKey);
  if (!identity) throw new Error("no identity");
  const store = new LogStore({
    db: web,
    origin: server.publicOrigin,
    accountId: identity.accountId,
    deviceKey,
  });
  return { row: await store.read(), capsule: await store.readRecovery() };
}

const wide = { signKinds: [1, 7], crypto: [] };

/** 開始の要求を数える（`drop` なら届けない）端末の設定。 */
function counting(server: Server, account: Account, drop = false) {
  const starts: string[] = [];
  const api = new ApiClient(server.publicOrigin, 2, account.key, (input, options) => {
    if (new URL(requestUrl(input)).pathname === "/v1/sessions" && options?.method === "POST") {
      starts.push(requestUrl(input));
      if (drop) return Promise.reject(new Error("fixture: session start lost before delivery"));
    }
    return server.forward(input, options);
  });
  const settings: ClientSettings = { ...settingsOf(account), api };
  return { settings, starts };
}

/** 新しいアプリを接続し、kind 7 を加える承認を、開始の要求を失わせて写しにする。 */
async function lostStart(server: Server, account: Account): Promise<PendingApproval> {
  const wasm = await kitWasm();
  const key = wasm.DeviceKey.generate();
  const client = key.publicKey;
  key.free();
  const settings = settingsOf(account);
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
  const dropped = counting(server, account, true);
  const row = (await listClients(dropped.settings)).find((entry) => entry.client === client);
  if (row?.session === undefined) throw new Error("no control session");
  await expect(
    approveClient(dropped.settings, client, "reauthorize", wide, {
      basis: row.startBasis,
      generation: row.session.generation,
    }),
  ).rejects.toBeDefined();
  expect(dropped.starts.length).toBeGreaterThan(0);
  const copy = loadPending(dropped.settings).find((entry) => entry.client === client);
  if (copy === undefined) throw new Error("no settings copy");
  expect(copy.stage).toBe("http");
  return copy;
}

async function resumeOnce(server: Server, account: Account) {
  const { settings, starts } = counting(server, account);
  const before = await headAfter(account);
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
    moved: (await headAfter(account)).seq !== before.seq,
    left: loadPending(settings).length,
  };
}

async function preparePlain(): Promise<Plain> {
  const server = await launchDeviceServer(2, kitOrigin, { RIME_JOB_PROTOCOL: "shared" });
  closers.push(() => server.close());
  const runtime = { ...(await browser(server)), protocol: 2 as const };
  dbs.push(runtime.db);
  const owner = await registerOwner(server, 0, runtime);
  closers.push(() => {
    owner.key.free();
  });
  const first = await createKit(server, owner, "plain-first.rime");
  const later = await createKit(server, owner, "plain-later.rime");
  await syncMembership(owner);
  // owner が検証した最後の普通の checkpoint（later を回復者に含む）。その後にもう一つ世代を出し、later がそこで
  // 自分の封を開けるようにする。
  const row = await savedRow(owner);
  const wasm = await kitWasm();
  const ordinary = headOfAnchor(wasm, row.anchor);
  expect(ordinary.seq).toBeGreaterThan(0);
  expect(row.checkpoint?.head).toEqual(ordinary);
  await createKit(server, owner, "plain-extra.rime");
  await syncMembership(owner);
  return { server, first, later: withAnchor(later, row.anchor), ordinary };
}

async function prepareRepaired(): Promise<Repaired> {
  const server = await launchDeviceServer(2, kitOrigin, { RIME_JOB_PROTOCOL: "shared" });
  closers.push(() => server.close());
  const runtime = { ...(await browser(server)), protocol: 2 as const };
  dbs.push(runtime.db);
  const owner = await registerOwner(server, 0, runtime);
  const second = await addSecondBrowser(server, owner);
  closers.push(() => {
    owner.key.free();
    second.key.free();
  });
  const used = await createKit(server, owner, "used.rime");
  const kits = {
    older: await createKit(server, owner, "older.rime"),
    tampered: await createKit(server, owner, "tampered.rime"),
    chain: await createKit(server, owner, "chain.rime"),
    repair2: await createKit(server, owner, "repair2.rime"),
  };
  await syncMembership(owner);
  expect((await second.log.catchUp()).result).toBe("current");
  const previous = (await savedRow(second)).head;
  // X: 公開部が正当で読めない記録。続けて読める記録（H）。
  await appendMarked(owner, previous, Uint8Array.of(0x7b));
  await appendMarked(owner, await headAfter(owner), Uint8Array.of(0x7c));
  const h = await headAfter(owner);
  expect(await second.log.catchUp()).toEqual({ result: "unavailable", reason: "verification" });
  const kitDb = freshDb();
  const run = await runRepair(server, used, kitDb);
  dbs.push(run.n.db);
  closers.push(() => {
    run.n.key.free();
  });
  expect(run.published.seq).toBe(h.seq + 1);
  return { server, owner, second, published: run.published, n: { key: run.n.key }, kits };
}

beforeAll(async () => {
  if (!available) return;
  stubStorage();
  plain = await preparePlain();
  repaired = await prepareRepaired();
}, 480_000);

afterAll(async () => {
  vi.unstubAllGlobals();
  for (const db of dbs) db.close();
  for (const close of closers.toReversed()) await close();
});

test.skipIf(!available)(
  "L149 pass: ordinary anchors (the first device's, an ordinary checkpoint) complete 4.7 without a repair ID, as before",
  async () => {
    const { server, first, later, ordinary } = requiredPlain();
    // 位置 0 のアンカー: checkpoint は無い（取りに行かない）。
    const one = await recover(server, first);
    expect(one.capsule.repair).toBeUndefined();
    expect((await reopen(server, one.web)).repair).toBeUndefined();

    // 普通の checkpoint のアンカー: その checkpoint を取り、WASM が復旧版でないと読む。
    const seen = rewriting(server);
    const two = await recover(server, later, { fetcher: seen.fetcher });
    expect(two.capsule.repair).toBeUndefined();
    expect(seen.seen).toContain(`/v1/sync/records/after/${ordinary.seq - 1}`);
    expect(seen.seen).toContain(`/v1/sync/checkpoints/${ordinary.seq}/wraps`);
    const opened = await reopen(server, two.web);
    expect(headOfAnchor(await kitWasm(), opened.anchor)).toEqual(ordinary);
    expect(opened.repair).toBeUndefined();
  },
  240_000,
);

test.skipIf(!available)(
  "L149 take: an ID-less capsule at an H+1 anchor (an older kit screen) takes the verified H+1 as the latest repair ID",
  async () => {
    const { server, published, kits } = requiredRepaired();
    const result = await recover(server, kits.older, {
      adjust: ({ repair, ...rest }) => {
        // 今の版のキットは越えた H+1 を渡す。欄の無い旧い版の capsule にする。
        expect(repair).toEqual(published);
        return rest;
      },
    });
    const opened = await reopen(server, result.web);
    expect(headOfAnchor(await kitWasm(), opened.anchor)).toEqual(published);
    expect(opened.repair).toEqual(published);
    const { row } = await storedRepair(server, result.web, opened.account.key.publicKey);
    expect(row?.repair).toEqual(published);
    // この端末の写しは最新の復旧の ID を持ち、ID の欄の無い写しは進まない。
    const made = await lostStart(server, opened.account);
    expect(made.repair).toEqual(published);
    const { repair: _repair, ...stripped } = made;
    localStorage.setItem(
      `rime.settings-approval/2/${opened.account.accountId}/${made.operationId}`,
      JSON.stringify(stripped),
    );
    const refused = await resumeOnce(server, opened.account);
    expect(refused).toMatchObject({ starts: 0, moved: false, left: 0 });
    expect(refused.resumed).toBeInstanceOf(ApprovalRepaired);
  },
  240_000,
);

test.skipIf(!available)(
  "L149: an unverifiable anchor checkpoint neither supplies the ID nor completes, and the browser can check again",
  async () => {
    const { server, published, kits } = requiredRepaired();
    const wasm = await kitWasm();
    const kitDb = freshDb();
    const web = freshDb();
    const anchorPage = `/v1/sync/records/after/${published.seq - 1}`;
    const anchorParts = `/v1/sync/checkpoints/${published.seq}/parts/0`;
    const anchorWraps = `/v1/sync/checkpoints/${published.seq}/wraps`;
    let mode: "parts" | "header" | "offline" | "honest" = "parts";
    const { fetcher } = rewriting(server, (path, body) => {
      if (mode === "parts" && path === anchorParts) {
        const part = body as { data: string };
        const flipped = part.data.startsWith("A")
          ? `B${part.data.slice(1)}`
          : `A${part.data.slice(1)}`;
        return { ...part, data: flipped };
      }
      if (mode === "header" && path === anchorPage) {
        const page = body as SyncRecords;
        const [entry, ...rest] = page.records;
        if (entry?.kind !== "checkpoint") throw new Error("expected the anchor checkpoint");
        const header = { ...entry.header, created_at: entry.header.created_at + 1 };
        return { ...page, records: [{ ...entry, header }, ...rest] };
      }
      return body;
    });
    const guarded: typeof fetch = (input, init) =>
      mode === "offline" && new URL(requestUrl(input)).pathname === anchorWraps
        ? Promise.reject(new TypeError("fixture: offline"))
        : fetcher(input, init);
    const kit = await RecoveryKit.open(
      wasm,
      kitDb,
      server.publicOrigin,
      kits.tampered,
      server.forward,
      undefined,
      2,
    );
    const first = await RecoveryBrowser.open(
      wasm,
      web,
      server.publicOrigin,
      true,
      guarded,
      undefined,
      2,
    );
    const recipient = first.recipient();
    const { deviceKey } = recipient;
    try {
      await kit.offer(recipient);
      await first.activate();
      const { repair, ...stripped } = await kit.handoff();
      expect(repair).toEqual(published);
      // 部品・ヘッダを変えた checkpoint では、受け取らない（ID を補わない）。
      await expect(first.stage(stripped)).rejects.toBeDefined();
      mode = "header";
      await expect(first.stage(stripped)).rejects.toBeDefined();
      mode = "honest";
      await first.stage(stripped);
      await kit.retire(stripped.head);
      // 完了の時に取れない: 完了せず、ID も行も保存しない。capsule は残る。
      mode = "offline";
      await expect(first.complete()).rejects.toBeDefined();
      const stuck = await storedRepair(server, web, deviceKey);
      expect(stuck.row).toBeUndefined();
      expect(stuck.capsule).toBeDefined();
      // 改ざんした応答でも、完了しない。
      mode = "parts";
      await expect(first.complete()).rejects.toBeDefined();
      expect((await storedRepair(server, web, deviceKey)).row).toBeUndefined();
      await first.release();
    } finally {
      kit.free();
      first.free();
    }
    // 確かめ直す: 開き直して、正直な応答で完了する。
    mode = "honest";
    const again = await RecoveryBrowser.open(
      wasm,
      web,
      server.publicOrigin,
      false,
      guarded,
      undefined,
      2,
    );
    try {
      expect(await again.completeIfRevoked()).toBe(true);
      await again.release();
    } finally {
      again.free();
    }
    expect((await reopen(server, web)).repair).toEqual(published);
    expect((await storedRepair(server, web, deviceKey)).capsule).toBeUndefined();
  },
  240_000,
);

test.skipIf(!available)(
  "L149 counter-example: kits made after a 4.7 across the repair, and their descendants' kits, complete 4.7 with the H+1 as the ID",
  async () => {
    const { server, published, kits } = requiredRepaired();
    const wasm = await kitWasm();
    // B: 越えた H+1 を渡す今の版のキットで受けた端末（アンカーは H+1）。
    const b = await recover(server, kits.chain);
    expect(b.capsule.repair).toEqual(published);
    let holder = await reopen(server, b.web);
    expect(headOfAnchor(wasm, holder.anchor)).toEqual(published);
    expect(holder.repair).toEqual(published);
    for (const name of ["kit-of-b.rime", "kit-of-c.rime"]) {
      // その端末が作ったキット: 作成時のアンカーは H+1 で、キットは復旧を越えない（capsule に欄が無い）。
      const file = await createKit(server, holder.account, name);
      await syncMembership(holder.account);
      expect(headOfAnchor(wasm, kitAnchor(file))).toEqual(published);
      const next = await recover(server, file);
      expect(next.capsule.repair).toBeUndefined();
      holder = await reopen(server, next.web);
      expect(headOfAnchor(wasm, holder.anchor)).toEqual(published);
      expect(holder.repair).toEqual(published);
      const { row } = await storedRepair(server, next.web, holder.account.key.publicKey);
      expect(row?.repair).toEqual(published);
    }
  },
  480_000,
);

test.skipIf(!available)(
  "G7: a copy bound to the first repair neither starts nor writes after the second repair; one bound to the second advances",
  async () => {
    const { server, second, published, n, kits } = requiredRepaired();
    const crossed = await second.log.catchUp();
    if (crossed.result !== "current") throw new Error("second did not cross the first repair");
    expect(crossed.snapshot.repair).toEqual(published);
    // 一回目と二回目の間に作った写し（一回目の ID に束縛）。
    const between = await lostStart(server, second);
    expect(between.repair).toEqual(published);

    // 二回目の X を一回目の N が書き（T2 は N だけ）、作成時のアンカーが一回目の X より前のキットが復旧する。
    const author = { api: v2(server, n.key), key: n.key, accountId: second.accountId };
    await appendMarked(author, await headAfter(second), Uint8Array.of(0x7b));
    const h2 = await headAfter(second);
    expect(await second.log.catchUp()).toEqual({ result: "unavailable", reason: "verification" });
    const kitDb = freshDb();
    const run = await runRepair(server, kits.repair2, kitDb);
    dbs.push(run.n.db);
    closers.push(() => {
      run.n.key.free();
    });
    expect(run.published.seq).toBe(h2.seq + 1);

    const after = await second.log.catchUp();
    if (after.result !== "current") throw new Error("second did not cross the second repair");
    expect(after.snapshot.repair).toEqual(run.published);
    const stopped = await resumeOnce(server, second);
    expect(stopped).toMatchObject({ starts: 0, moved: false, left: 0 });
    expect(stopped.resumed).toBeInstanceOf(ApprovalRepaired);
    expect(
      (await listClients(settingsOf(second))).find((entry) => entry.client === between.client)
        ?.permissionsV2?.signKinds ?? [],
    ).not.toContain(7);
    // 二回目の ID に束縛した新しい写しは、一回だけ送って確定する。
    const bound = await lostStart(server, second);
    expect(bound.repair).toEqual(run.published);
    const advanced = await resumeOnce(server, second);
    expect(advanced).toMatchObject({ resumed: 1, starts: 1, moved: true, left: 0 });
  },
  480_000,
);
