// oxlint-disable typescript/no-unsafe-type-assertion, import/max-dependencies, eslint/max-lines, eslint/max-lines-per-function, eslint/max-statements, eslint/no-await-in-loop, vitest/no-conditional-in-test, vitest/no-standalone-expect -- Real incidents are shared by the ordered cases (built in beforeAll); responses are rewritten as the server's own JSON.
// L150（docs/i6-log-repair.md の「権限と一回性」）: 通常の追加（QR・キットの画面からの登録）で入った端末のアンカーは、
// 追加した端末のペアリングのアンカー。追加した端末が復旧をまたいだ 4.7 で受けた端末（アンカーは H+1）なら、入った端末も
// アンカーが H+1 で自分では復旧を越えない。最初の行を作るときにアンカーの位置の checkpoint を core の repairAtHead で
// 検証し、復旧版ならその H+1 を最新の復旧の ID として最初の行と一緒に保存する。普通のアンカーは今のまま（ID 無し）。
// 検証できなければ最初の行を作らない（確かめ直せる）。
// 加えて Luca の条件: 通常の追加の端末で、復旧前の写し（同じオリジンに残った旧い端末の写し、F9 の前の写しの再送、
// X〜H の書き手を模した写し）が、開始・仮記録の再送・確定・取消のどれでも進まないこと（直す前の版でも、別の照合で
// 止まる）。最後に、4.7 の受け手が完了の前に越えた、より新しい復旧の ID を capsule の ID で上書きしないこと（t407 の WG1）。
// 本物のサーバ・製品の Web/WASM で確かめる。
import { writeFileSync } from "node:fs";
import { afterAll, beforeAll, expect, test, vi } from "vite-plus/test";
import type { SyncHead, SyncRecords } from "@rime/api-types";
import { ApiClient, opId } from "../api/index.ts";
import { loadPairingIdentity, type Connection } from "../storage/index.ts";
import { freshFactory, tab } from "../storage/test-support.ts";
import type { RecoveryCapsule } from "../sync/recovery-capsule.ts";
import { LogStore, type LocalLog } from "../sync/store.ts";
import { encode } from "../sync/wire.ts";
import { openAccount, type Account } from "../ui/account-flow.ts";
import { append } from "../ui/client-settings.ts";
import {
  ApprovalRepaired,
  ApprovalStopped,
  ApprovalUnconfirmed,
  ProvisionalUnknown,
} from "../ui/client-reapproval.ts";
import {
  approveClient,
  listClients,
  loadPending,
  resumeApprovals,
  type ClientSettings,
  type PendingApproval,
} from "../ui/clients.ts";
import { addDevice, pollJoining, startJoining } from "../ui/device-flow.ts";
import { browser, registerOwner, required, storage, stubStorage } from "../ui/flow-support.ts";
import { syncMembership } from "../ui/membership.ts";
import type { AppWasm } from "../ui/runtime.ts";
import { settingsOf } from "../ui/session-support.ts";
import { available, launchDeviceServer, requestUrl } from "./integration-support.ts";
import { openCurrentDevice } from "./pairing-state.ts";
import { encode as encodeBase64 } from "./protocol.ts";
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
  /** 普通の checkpoint（位置 > 0、復旧版でない）をアンカーに 4.7 で受けた端末。 */
  holder: Account;
  ordinary: SyncHead;
}

interface Repaired {
  server: Server;
  owner: Account;
  /** T の外の正直なブラウザ（F9 の前に写しを作り、復旧を越える）。 */
  second: Account;
  published: SyncHead;
  x: SyncHead;
  h: SyncHead;
  /** 一回目の復旧の N（WG1 の二回目の X を書く）。 */
  n: { key: DeviceKey };
  /** 復旧をまたいだ 4.7 で受けた端末（アンカーは H+1）。通常の追加の送り手。 */
  holder: Account;
  /** F9 の前に second が作った写し（開始の要求を失った http の段階）と、その仮記録を送った head。 */
  before: { copy: PendingApproval; sentHead: SyncHead };
  /** X〜H の書き手が書いた仮記録（範囲の中。H+1 は採らない）。 */
  attacker: { client: string; operationId: string; seq: number };
  kits: { resumed: Uint8Array; repair2: Uint8Array; lied: Uint8Array };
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

const wide = { signKinds: [1, 7], crypto: [] };
const copyKey = (accountId: string, operationId: string) =>
  `rime.settings-approval/2/${accountId}/${operationId}`;
const legacyKey = (accountId: string, operationId: string) =>
  `rime.pending-approval:${accountId}:${operationId}`;

/** 承認の写し（今の版・旧い接頭辞）を保存から消す（試験の間で写しを持ち越さない）。 */
function clearCopies(): void {
  for (const key of storage.keys())
    if (key.startsWith("rime.settings-approval/") || key.startsWith("rime.pending-approval:"))
      storage.delete(key);
}

/** キットのファイルの作成時のアンカーを置き換える（試験だけ。キットは自分で読み直す）。 */
function withAnchor(file: Uint8Array, anchor: Uint8Array): Uint8Array {
  const json = JSON.parse(new TextDecoder().decode(file)) as Record<string, unknown>;
  return new TextEncoder().encode(JSON.stringify({ ...json, anchor: encodeBase64(anchor) }));
}

/** 4.7: キットのファイルで新しいブラウザを登録し、引継ぎ・キットの失効・完了まで。 */
async function recover(
  server: Server,
  file: Uint8Array,
): Promise<{ web: Connection; capsule: RecoveryCapsule }> {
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
    server.forward,
    undefined,
    2,
  );
  try {
    await kit.offer(recovered.recipient());
    await recovered.activate();
    const capsule = await kit.handoff();
    await recovered.stage(capsule);
    await kit.retire(capsule.head);
    expect(await recovered.complete()).toBe(true);
    await recovered.release();
    return { web, capsule };
  } finally {
    kit.free();
    recovered.free();
  }
}

/** 4.7 の受け手を開き直して（再起動）、アカウントと、新しい権限ログで読んだ最新の復旧の ID。 */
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
  return { account, repair: after.snapshot.repair };
}

/**
 * 通常の追加（QR）: 新しいブラウザが招待を作り、`sender` が追加を承認し、新しいブラウザが有効になって、`sender` が鍵の
 * 世代を公開するまで。新しいブラウザの権限ログは、まだ読まない（最初の行はまだ無い）。`transport` は新しいブラウザの通信。
 */
async function joinFrom(server: Server, sender: Account, transport?: typeof fetch) {
  const rt = { ...(await browser(server, transport)), protocol: 2 as const };
  dbs.push(rt.db);
  const joining = required(await startJoining(rt), "a pairing attempt");
  const offered = await addDevice(sender, joining.invite, "Phone", "browser");
  const joined = required(await pollJoining(rt, joining.attempt), "an active new browser");
  await offered.finish();
  await syncMembership(sender);
  closers.push(() => {
    joined.account.key.free();
  });
  return joined.account;
}

function storeOf(account: Account): LogStore {
  return new LogStore({
    db: account.rt.db,
    origin: account.api.origin,
    accountId: account.accountId,
    deviceKey: account.key.publicKey,
  });
}

function storedRow(account: Account): Promise<LocalLog | undefined> {
  return storeOf(account).read();
}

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

async function freshClient(): Promise<string> {
  const key = (await kitWasm()).DeviceKey.generate();
  const client = key.publicKey;
  key.free();
  return client;
}

/** 新しいアプリを接続し、kind 7 を加える承認を、開始の要求を失わせて写しにする。 */
async function lostStart(server: Server, account: Account): Promise<PendingApproval> {
  const client = await freshClient();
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

/** 写しの再開を一回。送った開始の要求、ログの head の動き、写しの残り、結果を返す。 */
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

/** 権限ログへの書込み（`POST /v1/sync/*`）の送信を `sent` に残す通信。 */
function writing(sent: string[], transport: typeof fetch): typeof fetch {
  return (input, init) => {
    const path = new URL(requestUrl(input)).pathname;
    if (init?.method === "POST" && path.startsWith("/v1/sync/")) sent.push(path);
    return transport(input, init);
  };
}

/**
 * ID の無い端末（L150 の前、または H+1 を記録と偽るサーバ）で、写しを止める照合（docs/i6-log-repair.md の「権限と一回性」）。
 * H+1 は復旧前の未解決の仮記録を持ち越さないので、開始・確定・取消は R1(b) で止まる（`ApprovalStopped`）。P の由来の無い main の
 * 版は確かめられない（`ApprovalUnconfirmed`）。仮記録の再送は sentHead の厳密な後続を読めない（`ProvisionalUnknown`）。
 */
function stopWithoutId(name: string) {
  if (name.startsWith("legacy")) return ApprovalUnconfirmed;
  return name.includes("provisional") ? ProvisionalUnknown : ApprovalStopped;
}

async function grantsOf(account: Account, client: string) {
  return (await listClients(settingsOf(account))).find((entry) => entry.client === client)
    ?.permissionsV2;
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
  const later = await createKit(server, owner, "plain-later.rime");
  await syncMembership(owner);
  // owner が検証した最後の普通の checkpoint（later を回復者に含む）。その後にもう一つ世代を出し、later がそこで
  // 自分の封を開けるようにする。
  const row = await savedRow(owner);
  const ordinary = headOfAnchor(await kitWasm(), row.anchor);
  expect(ordinary.seq).toBeGreaterThan(0);
  expect(row.checkpoint?.head).toEqual(ordinary);
  await createKit(server, owner, "plain-extra.rime");
  await syncMembership(owner);
  const { web, capsule } = await recover(server, withAnchor(later, row.anchor));
  expect(capsule.repair).toBeUndefined();
  const opened = await reopen(server, web);
  expect(headOfAnchor(await kitWasm(), opened.account.identity.anchor)).toEqual(ordinary);
  expect(opened.repair).toBeUndefined();
  return { server, holder: opened.account, ordinary };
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
  const chain = await createKit(server, owner, "chain.rime");
  const kits = {
    resumed: await createKit(server, owner, "resumed.rime"),
    repair2: await createKit(server, owner, "repair2.rime"),
    lied: await createKit(server, owner, "lied.rime"),
  };
  await syncMembership(owner);

  // F9 の前（P まで）: second が承認を準備し、開始の要求を失った写しを残す（同じオリジンの旧い端末の写し）。
  const copy = await lostStart(server, second);
  expect(copy.repair).toBeUndefined();
  expect((await second.log.catchUp()).result).toBe("current");
  const previousRow = await savedRow(second);
  const provisional = required(copy.provisionalSeq, "the provisional position");
  const sentHead = required(previousRow.entries.get(provisional)?.parent, "the provisional parent");
  clearCopies();

  // X: 公開部が正当で読めない記録。続けて、範囲の書き手（owner）が仮記録（approve_session）を書く（H）。
  await appendMarked(owner, previousRow.head, Uint8Array.of(0x7b));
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
  const run = await runRepair(server, used, freshDb());
  dbs.push(run.n.db);
  closers.push(() => {
    run.n.key.free();
  });
  expect(run.published.seq).toBe(h.seq + 1);

  // 復旧をまたいだ 4.7 で受けた端末（今の版のキットは越えた H+1 を渡す。アンカーは H+1）。
  const { web, capsule } = await recover(server, chain);
  expect(capsule.repair).toEqual(run.published);
  const opened = await reopen(server, web);
  expect(headOfAnchor(await kitWasm(), opened.account.identity.anchor)).toEqual(run.published);
  expect(opened.repair).toEqual(run.published);
  return {
    server,
    owner,
    second,
    published: run.published,
    x,
    h,
    n: { key: run.n.key },
    holder: opened.account,
    before: { copy, sentHead },
    attacker,
    kits,
  };
}

beforeAll(async () => {
  if (!available) return;
  stubStorage();
  plain = await preparePlain();
  repaired = await prepareRepaired();
}, 600_000);

afterAll(async () => {
  vi.unstubAllGlobals();
  for (const db of dbs) db.close();
  for (const close of closers.toReversed()) await close();
});

test.skipIf(!available)(
  "L150: a browser added by QR from an H+1-anchored browser saves H+1 as its latest repair ID with its first row, and its copies carry it",
  async () => {
    const { server, published, holder } = requiredRepaired();
    const wasm = await kitWasm();
    const seen = rewriting(server);
    const added = await joinFrom(server, holder, seen.fetcher);
    // アンカーは送り手のもの（H+1）。まだ行は無い。
    expect(headOfAnchor(wasm, added.identity.anchor)).toEqual(published);
    expect(await storedRow(added)).toBeUndefined();
    const after = await added.log.catchUp();
    if (after.result !== "current")
      throw new Error(`the added browser cannot read: ${after.result}`);
    expect(after.snapshot.repair).toEqual(published);
    expect((await savedRow(added)).repair).toEqual(published);
    // アンカーの位置の checkpoint を取って検証した。
    expect(seen.seen).toContain(`/v1/sync/records/after/${published.seq - 1}`);
    expect(seen.seen).toContain(`/v1/sync/checkpoints/${published.seq}/wraps`);

    // この端末の写しは最新の復旧の ID を持つ。ID の欄の無い写しは進まず、ID 付きの写しは一回だけ送って確定する。
    const made = await lostStart(server, added);
    expect(made.repair).toEqual(published);
    const { repair: _repair, ...stripped } = made;
    localStorage.setItem(copyKey(added.accountId, made.operationId), JSON.stringify(stripped));
    const refused = await resumeOnce(server, added);
    expect(refused).toMatchObject({ starts: 0, moved: false, left: 0 });
    expect(refused.resumed).toBeInstanceOf(ApprovalRepaired);
    expect((await grantsOf(added, made.client))?.signKinds ?? []).not.toContain(7);
    const bound = await lostStart(server, added);
    expect(bound.repair).toEqual(published);
    const advanced = await resumeOnce(server, added);
    expect(advanced).toMatchObject({ resumed: 1, starts: 1, moved: true, left: 0 });
    expect(await grantsOf(added, bound.client)).toMatchObject(wide);

    // 最初の保存が世代の公開（syncMembership）の端末も同じ。
    const published2 = await joinFrom(server, holder);
    expect(await storedRow(published2)).toBeUndefined();
    await syncMembership(published2);
    expect((await savedRow(published2)).repair).toEqual(published);

    // 入った端末がさらに通常の追加をした端末（アンカーはまだ H+1）も同じ。
    const next = await joinFrom(server, added);
    expect(headOfAnchor(wasm, next.identity.anchor)).toEqual(published);
    const read = await next.log.catchUp();
    if (read.result !== "current") throw new Error(`the next browser cannot read: ${read.result}`);
    expect(read.snapshot.repair).toEqual(published);
    expect((await savedRow(next)).repair).toEqual(published);
    clearCopies();
  },
  480_000,
);

test.skipIf(!available)(
  "L150 pass: a browser added by QR from an ordinary-checkpoint anchor reads that checkpoint and saves no repair ID, as before",
  async () => {
    const { server, holder, ordinary } = requiredPlain();
    const wasm = await kitWasm();
    const seen = rewriting(server);
    const added = await joinFrom(server, holder, seen.fetcher);
    expect(headOfAnchor(wasm, added.identity.anchor)).toEqual(ordinary);
    const after = await added.log.catchUp();
    if (after.result !== "current")
      throw new Error(`the added browser cannot read: ${after.result}`);
    expect(after.snapshot.repair).toBeUndefined();
    expect((await savedRow(added)).repair).toBeUndefined();
    expect(seen.seen).toContain(`/v1/sync/records/after/${ordinary.seq - 1}`);
    expect(seen.seen).toContain(`/v1/sync/checkpoints/${ordinary.seq}/wraps`);
  },
  240_000,
);

test.skipIf(!available)(
  "L150: an unverifiable anchor checkpoint saves no first row (no ID-less row), and the browser can check again",
  async () => {
    const { server, published, holder } = requiredRepaired();
    const anchorPage = `/v1/sync/records/after/${published.seq - 1}`;
    const anchorParts = `/v1/sync/checkpoints/${published.seq}/parts/0`;
    const anchorWraps = `/v1/sync/checkpoints/${published.seq}/wraps`;
    let mode: "parts" | "header" | "offline" | "honest" = "honest";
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
    const added = await joinFrom(server, holder, guarded);
    expect(await storedRow(added)).toBeUndefined();
    for (const next of ["parts", "header", "offline"] as const) {
      mode = next;
      // 読取り（catchUp）でも、世代の公開（syncMembership）でも、ID 無しの最初の行を保存しない。
      expect({ mode, read: await added.log.catchUp() }).toMatchObject({
        mode,
        read: { result: "unavailable" },
      });
      await expect(syncMembership(added)).rejects.toBeDefined();
      expect({ mode, row: await storedRow(added) }).toEqual({ mode, row: undefined });
    }
    // 確かめ直す: 正直な応答で、H+1 の ID と一緒に最初の行を保存する。
    mode = "honest";
    const after = await added.log.catchUp();
    if (after.result !== "current")
      throw new Error(`the added browser cannot read: ${after.result}`);
    expect(after.snapshot.repair).toEqual(published);
    expect((await savedRow(added)).repair).toEqual(published);
  },
  240_000,
);

test.skipIf(!available)(
  "Luca's condition: on a browser added by QR, copies from before the repair advance at no stage (start, provisional resend, confirm, cancel), also when the server hides the H+1 as a record",
  async () => {
    const { server, owner, second, holder, published, before, attacker, x, h } = requiredRepaired();
    // サーバが、アンカーの位置（H+1 の checkpoint）を記録と偽る。新しい端末は確かめられずに ID 無しの行を作る
    // （L150 の残り。L150 の前と同じ状態）。そこでも、下の写しは別の照合で止まる。
    const anchorPage = `/v1/sync/records/after/${published.seq - 1}`;
    const { fetcher: lying } = rewriting(server, (path, body) => {
      if (path !== anchorPage) return body;
      const page = body as SyncRecords;
      const [entry, ...rest] = page.records;
      if (entry?.kind !== "checkpoint") throw new Error("expected the anchor checkpoint");
      return { ...page, records: [{ kind: "record", record: { header: entry.header } }, ...rest] };
    });
    // 端末ごとの、権限ログへの書込み（`POST /v1/sync/*`）の送信。写しの再開は一つも送らない。
    const writes = { honest: [] as string[], lied: [] as string[] };
    const devices = {
      honest: await joinFrom(server, holder, writing(writes.honest, server.forward)),
      lied: await joinFrom(server, holder, writing(writes.lied, lying)),
    };
    const traces: Record<string, unknown> = {};
    for (const [label, added] of Object.entries(devices)) {
      const now = await added.log.catchUp();
      if (now.result !== "current")
        throw new Error(`the ${label} browser cannot read: ${now.result}`);
      // 正直なサーバでは、直した版で H+1、直す前の版で無し（そのときも、下の写しは別の照合で止まる）。偽るサーバでは無し。
      const latest = now.snapshot.repair;
      expect({ label, hidden: label === "lied" && latest !== undefined }).toEqual({
        label,
        hidden: false,
      });
      const { accountId } = added;
      const own = added.key.publicKey;
      const { sentHead } = before;
      const oldKey = required(before.copy.deviceKey, "the old device key");
      const { provisionalSeq: _p, provisionalFrom: _f, ...unsent } = before.copy;
      const imitation = {
        v: 2,
        operationId: attacker.operationId,
        accountId,
        signerKey: added.identity.signer.groupKey,
        client: attacker.client,
        expectedGeneration: 0,
        kind: "reauthorize",
        permissions: wide,
        startBy: added.api.now() + 3600,
      } as const;
      const pointing = {
        ...imitation,
        provisionalSeq: attacker.seq,
        provisionalFrom: "append",
      } as const;
      const copies: Record<string, PendingApproval> = {};
      for (const [device, deviceKey] of [
        // 同じオリジンに残った旧い端末の写し（作った端末の鍵）。
        ["old", oldKey],
        // 鍵の照合を外して、ほかの照合だけで止まることを見る（端末の鍵は公開の値）。
        ["own", own],
      ] as const) {
        copies[`pre-F9 start (${device})`] = { ...before.copy, deviceKey };
        copies[`pre-F9 provisional resend (${device})`] = {
          ...unsent,
          deviceKey,
          stage: "provisional",
          sentHead,
        };
        copies[`pre-F9 confirm (${device})`] = { ...before.copy, deviceKey, stage: "confirm" };
        copies[`pre-F9 cancel (${device})`] = {
          ...before.copy,
          deviceKey,
          stage: "cancel",
          cancelReason: "conflict",
        };
      }
      for (const [device, deviceKey] of [
        // X〜H の書き手（owner）の写しを模す。
        ["writer", owner.key.publicKey],
        ["own", own],
      ] as const) {
        copies[`X..H start (${device})`] = { ...pointing, deviceKey, stage: "http" };
        copies[`X..H provisional resend at X (${device})`] = {
          ...imitation,
          deviceKey,
          stage: "provisional",
          sentHead: x,
        };
        copies[`X..H provisional resend at H (${device})`] = {
          ...imitation,
          operationId: opId(),
          deviceKey,
          stage: "provisional",
          sentHead: h,
        };
        copies[`X..H confirm (${device})`] = { ...pointing, deviceKey, stage: "confirm" };
        copies[`X..H cancel (${device})`] = {
          ...pointing,
          deviceKey,
          stage: "cancel",
          cancelReason: "conflict",
        };
      }
      const legacy = {
        operationId: before.copy.operationId,
        client: before.copy.client,
        expectedGeneration: before.copy.expectedGeneration,
        kind: before.copy.kind,
        permissions: before.copy.permissions,
        provisionalSeq: before.copy.provisionalSeq,
      };
      const stoppedBy: Record<string, string> = {};
      const resume = async (name: string, key: string, value: unknown, again = false) => {
        clearCopies();
        for (let round = 0; round < (again ? 2 : 1); round += 1) {
          // 古いタブや保存の戻りが同じ写しを書き直しても（再送）、同じく進まない。
          localStorage.setItem(key, JSON.stringify(value));
          const written = writes[label as keyof typeof writes].length;
          const result = await resumeOnce(server, added);
          const sent = writes[label as keyof typeof writes].length - written;
          const { starts, moved } = result;
          expect({ name, round, starts, moved }).toEqual({ name, round, starts: 0, moved: false });
          expect({ name, round, failures: result.failures.length }).toEqual({
            name,
            round,
            failures: 1,
          });
          const [failure] = result.failures;
          // ID を持つ端末では、どの写しも ID の照合（ApprovalRepaired）で止まり、片付く。持たなければ別の照合で止まる。
          const repairedStop = failure instanceof ApprovalRepaired;
          expect({ name, repairedStop, left: repairedStop ? result.left : 0 }).toEqual({
            name,
            repairedStop: latest !== undefined,
            left: 0,
          });
          // 止めた照合（エラーの型）と、書込みの送信 0。ID の無い端末では、設計の「権限と一回性」の別の照合で止まる。
          const expected = latest === undefined ? stopWithoutId(name) : ApprovalRepaired;
          const actual = failure instanceof Error ? failure.constructor : undefined;
          expect({
            name,
            round,
            stoppedBy: actual?.name,
            exact: actual === expected,
            sent,
          }).toEqual({
            name,
            round,
            stoppedBy: expected.name,
            exact: true,
            sent: 0,
          });
          stoppedBy[`${name}${round === 0 ? "" : " (saved again)"}`] =
            failure instanceof Error ? failure.constructor.name : String(failure);
        }
      };
      for (const [name, copy] of Object.entries(copies))
        await resume(
          name,
          copyKey(accountId, copy.operationId),
          copy,
          name.startsWith("pre-F9 start"),
        );
      // main の版（旧い接頭辞）の写し。引き継ぎで、http は期限切れの取消、confirm はログ専用の移行になる。
      await resume("legacy start", legacyKey(accountId, legacy.operationId), {
        ...legacy,
        stage: "http",
      });
      await resume("legacy confirm", legacyKey(accountId, legacy.operationId), {
        ...legacy,
        stage: "confirm",
      });
      clearCopies();
      traces[label] = { repairId: latest ?? null, stoppedBy };
      for (const client of [before.copy.client, attacker.client])
        expect((await grantsOf(added, client))?.signKinds ?? []).not.toContain(7);
      // 書込みの数え方の確かめ: この端末自身の承認の仮記録と確定は、同じ通信で数える。
      const counted = writes[label as keyof typeof writes].length;
      await lostStart(server, added);
      expect(writes[label as keyof typeof writes].length).toBeGreaterThan(counted);
      clearCopies();
    }
    expect((await grantsOf(second, before.copy.client))?.signKinds ?? []).not.toContain(7);
    // どの照合が止めたかを報告に残す（`RIME_L150_TRACE` にファイルの場所を渡したときだけ）。
    const trace = process.env["RIME_L150_TRACE"];
    if (trace !== undefined) writeFileSync(trace, JSON.stringify(traces, null, 2));
  },
  480_000,
);

test.skipIf(!available)(
  "t414 GM1: a 4.7 browser still refuses a record at its H+1 anchor (the first row's leniency is not 4.7's), and neither stages nor completes",
  async () => {
    const { server, published, kits, holder } = requiredRepaired();
    const wasm = await kitWasm();
    const kitDb = freshDb();
    const web = freshDb();
    // サーバが、受け手のアンカーの位置（H+1 の checkpoint）を記録と偽る。
    const anchorPage = `/v1/sync/records/after/${published.seq - 1}`;
    let lying = true;
    const { fetcher } = rewriting(server, (path, body) => {
      if (!lying || path !== anchorPage) return body;
      const page = body as SyncRecords;
      const [entry, ...rest] = page.records;
      if (entry?.kind !== "checkpoint") throw new Error("expected the anchor checkpoint");
      return { ...page, records: [{ kind: "record", record: { header: entry.header } }, ...rest] };
    });
    const kit = await RecoveryKit.open(
      wasm,
      kitDb,
      server.publicOrigin,
      kits.lied,
      server.forward,
      undefined,
      2,
    );
    const first = await RecoveryBrowser.open(
      wasm,
      web,
      server.publicOrigin,
      true,
      fetcher,
      undefined,
      2,
    );
    const recipient = first.recipient();
    const { deviceKey } = recipient;
    const stored = () =>
      new LogStore({
        db: web,
        origin: server.publicOrigin,
        accountId: holder.accountId,
        deviceKey,
      });
    try {
      await kit.offer(recipient);
      await first.activate();
      // 欄の無い capsule（アンカーの後から読むキット、旧い版のキット画面）: 受け手がアンカーの位置を読む。
      const { repair, ...stripped } = await kit.handoff();
      expect(repair).toEqual(published);
      // 受け取りは、記録の答えを「復旧版でない」とせずに止まる（L149 の厳しい検証のまま）。
      await expect(first.stage(stripped)).rejects.toBeDefined();
      expect(await stored().readRecovery()).toBeUndefined();
      lying = false;
      await first.stage(stripped);
      await kit.retire(stripped.head);
      // 完了も、記録の答えでは ID 無しで確定しない。
      lying = true;
      await expect(first.complete()).rejects.toBeDefined();
      expect(await stored().read()).toBeUndefined();
      expect(await stored().readRecovery()).toBeDefined();
      await first.release();
    } finally {
      kit.free();
      first.free();
    }
    // 正直な応答で確かめ直すと、H+1 を ID にして完了する。
    lying = false;
    const again = await RecoveryBrowser.open(
      wasm,
      web,
      server.publicOrigin,
      false,
      fetcher,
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
  },
  240_000,
);

test.skipIf(!available)(
  "WG1 and t414 GM2: a 4.7 browser and a QR-added browser that cross a newer repair before their first row keep the newer ID, not their anchor's or capsule's",
  async () => {
    const { server, second, published, n, kits, holder } = requiredRepaired();
    const wasm = await kitWasm();
    const kitDb = freshDb();
    const web = freshDb();
    // 受け手の世代の公開（POST /v1/sync/epochs）が確定した後の、最初の行の保存だけを失敗させる（capsule は残る）。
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
      previous,
      next,
    ) {
      if (publishedEpoch && failed === 0) {
        failed += 1;
        return Promise.resolve(false);
      }
      return save.call(this, previous, next);
    });
    const kit = await RecoveryKit.open(
      wasm,
      kitDb,
      server.publicOrigin,
      kits.resumed,
      server.forward,
      undefined,
      2,
    );
    const first = await RecoveryBrowser.open(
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
    } finally {
      failing.mockRestore();
      kit.free();
      first.free();
    }

    // GM2: 通常の追加で入り、まだ最初の行を持たない端末（アンカーは一回目の H+1）。
    const added = await joinFrom(server, holder);
    expect(headOfAnchor(wasm, added.identity.anchor)).toEqual(published);
    expect(await storedRow(added)).toBeUndefined();

    // 完了の前に二回目の復旧: 一回目の N が X を書き（T2 は N だけ）、作成時のアンカーが一回目の X より前のキットが復旧する。
    const author = { api: v2(server, n.key), key: n.key, accountId: second.accountId };
    await appendMarked(author, await headAfter(second), Uint8Array.of(0x7b));
    const run = await runRepair(server, kits.repair2, freshDb());
    dbs.push(run.n.db);
    closers.push(() => {
      run.n.key.free();
    });
    expect(run.published.seq).toBeGreaterThan(published.seq);

    // 開き直して完了する: 読取りが二回目の H+1 を越え、capsule の一回目の ID で上書きしない。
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
    const opened = await reopen(server, web);
    expect(opened.repair).toEqual(run.published);
    expect((await savedRow(opened.account)).repair).toEqual(run.published);
    expect(await storeOf(opened.account).readRecovery()).toBeUndefined();

    // GM2: 最初の読取りが二回目の H+1 を越える。最初の行に置いたアンカーの一回目の ID で上書きしない。
    const read = await added.log.catchUp();
    if (read.result !== "current") throw new Error(`the added browser cannot read: ${read.result}`);
    expect(read.snapshot.repair).toEqual(run.published);
    expect((await savedRow(added)).repair).toEqual(run.published);
  },
  480_000,
);
