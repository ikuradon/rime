// oxlint-disable import/max-dependencies, eslint/max-lines, eslint/max-lines-per-function, eslint/max-statements, eslint/no-await-in-loop, vitest/no-conditional-in-test, vitest/no-conditional-expect, vitest/require-to-throw-message, vitest/no-standalone-expect, typescript/no-unsafe-type-assertion, oxc/no-map-spread -- One real incident is shared by the ordered R-c2 cases (built in beforeAll); responses are rewritten as the server's own JSON; narrowing results is a type guard.
// F9 R-c2（docs/i6-log-repair.md の R-c）: 公開の後に、T の外の正直なブラウザと残るキットが、R-c1 の core／WASM の
// 読み手の口で H+1 を読み直して再開する。本物のサーバで、X〜H の中に通常の checkpoint を含む範囲を作る。
// 試験の番号は設計の「試験」の表。公開済みの復旧の再読（試験 13）の Web の試験として、規則のマニフェストの
// `repair_reread` がこのファイルを指す。
import { afterAll, beforeAll, expect, test, vi } from "vite-plus/test";
import type { SyncHead, SyncRecords } from "@rime/api-types";
import { ApiClient, ApiFailure, opId } from "../api/index.ts";
import { loadPairingIdentity, type Connection } from "../storage/index.ts";
import { freshFactory, tab } from "../storage/test-support.ts";
import { failure, PermissionLogStopped, RepairReregister } from "../sync/failure.ts";
import { openPermissionLog } from "../sync/index.ts";
import {
  carriedTagIndex,
  firstLocalLog,
  observeRepair,
  readLatest,
  until,
  type Observed,
  type Reader,
  type RepairTrace,
} from "../sync/read.ts";
import { scope } from "../sync/recovery.ts";
import { LogStore, type LocalLog } from "../sync/store.ts";
import type { LogRepairWasm } from "../sync/wasm.ts";
import type { Account } from "../ui/account-flow.ts";
import { browser, registerOwner, stubStorage } from "../ui/flow-support.ts";
import { describeError } from "../ui/messages.ts";
import { syncMembership } from "../ui/membership.ts";
import { REPAIR_REREGISTER } from "../ui/repair-text.ts";
import { approvalFailureText, repairedText } from "../ui/client-approval-text.ts";
import { ApprovalRepaired } from "../ui/client-reapproval.ts";
import {
  approveClient,
  listClients,
  loadPending,
  reapprovalOutcome,
  resumeApprovals,
} from "../ui/clients.ts";
import { settingsOf } from "../ui/session-support.ts";
import { available, launchDeviceServer, requestUrl } from "./integration-support.ts";
import { devices } from "./index.ts";
import { RecoveryBrowser } from "./recovery.ts";
import { RecoveryKit } from "./recovery-kit.ts";
import { RepairKit } from "./repair-kit.ts";
import type { DeviceKey } from "./wasm.ts";
import {
  appendReadable,
  headOfAnchor,
  reconciledHistory,
  rewriting,
  runRepair,
  savedRow,
  unavailable,
  type Wasm,
} from "./repair-reread.integration-support.ts";
import {
  addSecondBrowser,
  appendMarked,
  connectClient,
  createKit,
  headAfter,
  kitOrigin,
  kitWasm,
  markedFixtureRecord,
  rotateMarked,
  v2,
  type Server,
} from "./repair.integration-support.ts";

interface World {
  server: Server;
  wasm: Wasm;
  owner: Account;
  /** T の外の正直なブラウザ（X で止まる）。 */
  second: Account;
  kits: { used: Uint8Array; remaining: Uint8Array; later: Uint8Array };
  /** 範囲の前の、印付きで正当な記録（Y）が足した秘密。 */
  secret: string;
  /** second の保存済みの行: Y の前と P。 */
  beforeY: LocalLog;
  previous: LocalLog;
  x: SyncHead;
  alternateX: Awaited<ReturnType<typeof markedFixtureRecord>>;
  ordinary: SyncHead;
  h: SyncHead;
  published: SyncHead;
  /** P の状態に残る、照合済みの確定の履歴。 */
  jobId: string;
  /** 一回目の N（二回目の X を書く）。 */
  n: { key: DeviceKey; db: Connection };
  dbs: Connection[];
}

let world: World | undefined;
const opened: { free(): void }[] = [];

function required(): World {
  if (world === undefined) throw new Error("the published repair was not prepared");
  return world;
}

function freshDb(): Connection {
  const db = tab(freshFactory());
  required().dbs.push(db);
  return db;
}

function reader(fetcher?: typeof fetch): Reader & { wasm: LogRepairWasm } {
  const { server, wasm, second } = required();
  return {
    wasm,
    api: new ApiClient(server.publicOrigin, 2, second.key, fetcher ?? server.forward),
    key: second.key,
    accountId: second.accountId,
    signerKey: second.identity.signer.groupKey,
  };
}

async function readFrom(
  row: LocalLog,
  options: { fetcher?: typeof fetch; requiredHead?: SyncHead } = {},
): Promise<{ row: LocalLog; trace: RepairTrace; error?: unknown }> {
  const copy = structuredClone(row);
  const trace: RepairTrace = { crossed: [] };
  try {
    await readLatest(reader(options.fetcher), copy, 0, undefined, options.requiredHead, trace);
    return { row: copy, trace };
  } catch (error) {
    return { row: copy, trace, error };
  }
}

beforeAll(async () => {
  if (!available) return;
  const server = await launchDeviceServer(2, kitOrigin, { RIME_JOB_PROTOCOL: "shared" });
  stubStorage();
  const runtime = { ...(await browser(server)), protocol: 2 as const };
  const wasm = await kitWasm();
  const owner = await registerOwner(server, 0, runtime);
  const second = await addSecondBrowser(server, owner);
  const used = await createKit(server, owner, "used.rime");
  const remaining = await createKit(server, owner, "remaining.rime");
  await syncMembership(owner);
  const clientKey = wasm.DeviceKey.generate();
  const client = clientKey.publicKey;
  clientKey.free();
  await connectClient(owner, client);
  // P の状態に確定の履歴を持たせる（H+1 の持ち越しの印に入る）。履歴は世代の公開で照合される。
  let later: Uint8Array = new Uint8Array();
  const { jobId } = await reconciledHistory(server, owner, async () => {
    later = await createKit(server, owner, "later.rime");
  });
  expect((await second.log.catchUp()).result).toBe("current");
  const beforeY = await savedRow(second);
  expect(beforeY.history?.has(jobId)).toBe(true);
  // Y: 範囲の前の、印付きで正当な記録。書き換えた読み手だけがここで止まる（別の X の試験）。
  const secret = wasm.newCandidate();
  await appendReadable(owner, await headAfter(owner), { kind: "issue_secret", secret });
  expect((await second.log.catchUp()).result).toBe("current");
  const previous = await savedRow(second);
  expect(previous.head).toEqual(await headAfter(owner));

  const alternateX = await markedFixtureRecord(owner, previous.head, Uint8Array.of(0x7b));
  await appendMarked(owner, previous.head, Uint8Array.of(0x7b));
  const x = await headAfter(owner);
  // 範囲の中の通常の checkpoint（試験 9）。
  const { head: ordinary } = await rotateMarked(owner, x);
  // 範囲の中の、読める block（タグも正しい）。X を正当と読んだ端末は H+1 まで進む（item 62）。
  await appendReadable(owner, ordinary, {
    kind: "restrict",
    client,
    effect: { kind: "block" },
    operationId: opId(),
  });
  const h = await headAfter(owner);
  // second は X で止まり、P の行を保つ。
  expect(await second.log.catchUp()).toEqual({ result: "unavailable", reason: "verification" });
  expect((await savedRow(second)).head).toEqual(previous.head);

  const kitDb = tab(freshFactory());
  const { published, n } = await runRepair(server, used, kitDb);
  expect(published.seq).toBe(h.seq + 1);
  world = {
    server,
    wasm,
    owner,
    second,
    kits: { used, remaining, later },
    jobId,
    secret,
    beforeY,
    previous,
    x,
    alternateX,
    ordinary,
    h,
    published,
    n,
    dbs: [runtime.db, kitDb, n.db],
  };
}, 180_000);

afterAll(async () => {
  vi.unstubAllGlobals();
  for (const item of opened) item.free();
  const current = world;
  if (current === undefined) return;
  current.owner.key.free();
  current.second.key.free();
  current.n.key.free();
  for (const db of current.dbs) db.close();
  await current.server.close();
});

test.skipIf(!available)(
  "R-c2 8: matching rereads must also match the first view of X",
  async () => {
    const { previous, alternateX } = required();
    const row = structuredClone(previous);
    const seen = { kind: "record", record: alternateX } as const;
    // The first view is a separate, offline fixture. The real server serves the same X on both rereads.
    expect((await observeRepair(reader(), row, seen)).kind).toBe("unstable");
    expect(row).toEqual(previous);
  },
  120_000,
);

test.skipIf(!available)(
  "R-c2: a public-only H+1 discards P's plaintext and epoch key",
  async () => {
    const { previous, published, server, wasm } = required();
    expect(previous.state).toBeDefined();
    expect(previous.wrap).toBeDefined();
    const publicKeyOnly = wasm.DeviceKey.generate();
    let publicOnly = false;
    try {
      const authenticated = reader(async (input, init) => {
        const response = await server.forward(input, init);
        if (requestUrl(input).endsWith(`/v1/sync/checkpoints/${published.seq}/wraps`))
          publicOnly = true;
        return response;
      });
      const row = structuredClone(previous);
      const trace: RepairTrace = { crossed: [] };
      // Exercise the fallback with the authentic published checkpoint and an identity with no matching wrap.
      const candidateReader = {
        ...authenticated,
        api: until(authenticated.api, published),
        get key() {
          return publicOnly ? publicKeyOnly : authenticated.key;
        },
      };
      await readLatest(candidateReader, row, 0, undefined, published, trace);
      expect(trace.crossed.map(({ head }) => head)).toEqual([published]);
      expect(row.head).toEqual(published);
      expect(row.state).toBeUndefined();
      expect(row.wrap).toBeUndefined();
    } finally {
      publicKeyOnly.free();
    }
  },
  120_000,
);

test.skipIf(!available)(
  "R-c2: the carried tag list must match the recovered plaintext",
  async () => {
    const { previous, published } = required();
    const authenticated = reader();
    const row = structuredClone(previous);
    await readLatest(
      { ...authenticated, api: until(authenticated.api, published) },
      row,
      0,
      undefined,
      published,
    );
    const { state, wrap } = row;
    const entry = row.entries.get(published.seq);
    if (state === undefined || wrap === undefined || entry?.kind !== "checkpoint")
      throw new Error("expected an opened recovery checkpoint");
    const tags = [...(entry.requests?.keys() ?? []), ...(entry.approvalRecords?.keys() ?? [])];
    expect(tags.length).toBeGreaterThan(0);
    expect(carriedTagIndex(authenticated, state, wrap, tags).approvalRecords).toEqual(
      entry.approvalRecords,
    );
    expect(() => carriedTagIndex(authenticated, state, wrap, tags.slice(1))).toThrow();
  },
  120_000,
);

test.skipIf(!available)(
  "R-c2 2 and 3: the remaining kit crosses H+1 and a 4.7 browser receives the H+1 anchor",
  async () => {
    const { server, wasm, kits, published, x } = required();
    // キット自身は作成時のアンカーから読み直し、X で観測を作って H+1 を越える。
    const kitDb = freshDb();
    const kit = await RecoveryKit.open(
      wasm,
      kitDb,
      server.publicOrigin,
      kits.remaining,
      server.forward,
      undefined,
      2,
    );
    opened.push(kit);
    const web = freshDb();
    const recovered = await RecoveryBrowser.open(
      wasm,
      web,
      server.publicOrigin,
      true,
      server.forward,
      undefined,
      2,
    );
    opened.push(recovered);
    const id = recovered.recipient().deviceKey;
    await kit.offer(recovered.recipient());
    await recovered.activate();
    // 新しいブラウザが受け取ったアンカーは過去の H+1（capsule の head 以下）。過去の X は診断しない。
    const identity = await loadPairingIdentity(web, server.publicOrigin, id);
    if (!identity) throw new Error("no identity");
    expect(headOfAnchor(wasm, identity.anchor)).toEqual(published);
    expect(identity.anchor.length).toBeGreaterThan(0);
    const capsule = await kit.handoff();
    expect(capsule.head.seq).toBeGreaterThanOrEqual(published.seq);
    // 厳密な head の照合を通って受領する。
    await recovered.stage(capsule);
    await kit.retire(capsule.head);
    expect(await recovered.complete()).toBe(true);
    await recovered.release();
    const list = await devices(v2(server, required().second.key));
    expect(list.devices.find((device) => device.device_key === id)?.state).toBe("active");
    expect(x.seq).toBeLessThan(published.seq);
  },
  180_000,
);

test.skipIf(!available)(
  "R-c2 8: an observation needs the same X twice, public conformance and the own epoch key",
  async () => {
    const { previous, x, wasm } = required();
    const xPath = `/v1/sync/records/after/${previous.head.seq}`;
    // 再取得で暗号文が違う: 観測を作らず、元の失敗のまま止まる。
    const changed = rewriting(required().server, (path, body, count) => {
      if (path !== xPath || count < 3) return body;
      const page = body as SyncRecords;
      const [first] = page.records;
      if (first?.kind !== "record") return body;
      return {
        ...page,
        records: [
          { ...first, record: { ...first.record, ciphertext: `${first.record.ciphertext}AA` } },
          ...page.records.slice(1),
        ],
      };
    });
    const unstable = await readFrom(previous, { fetcher: changed.fetcher });
    expect(unstable.error).toBeDefined();
    expect(unstable.error).not.toBeInstanceOf(ApiFailure);
    expect(unstable.trace.stopped?.observed.kind).toBe("unstable");
    expect(unstable.trace.crossed).toEqual([]);
    // 観測の P は読み手の行と別の、変えていない複製（契約の 1）。
    expect(unstable.trace.stopped?.previous).toEqual(previous);

    // 暗号文の hash が合わない X（毎回同じ）: 公開の適合に落ちる。
    const forged = rewriting(required().server, (path, body) => {
      if (path !== xPath) return body;
      const page = body as SyncRecords;
      const [first] = page.records;
      if (first?.kind !== "record") return body;
      return {
        ...page,
        records: [
          { ...first, record: { ...first.record, ciphertext: `${first.record.ciphertext}AA` } },
          ...page.records.slice(1),
        ],
      };
    });
    const publicFailure = await readFrom(previous, { fetcher: forged.fetcher });
    expect(publicFailure.trace.stopped?.observed.kind).toBe("public");
    expect(publicFailure.trace.crossed).toEqual([]);

    // 通信の失敗・503（L129 の保留・照合待ち）: 観測にせず、ApiFailure のまま止まる。
    for (const at of [2, 3]) {
      const held = rewriting(required().server, (path, body, count) =>
        path === xPath && count === at ? unavailable() : body,
      );
      const result = await readFrom(previous, { fetcher: held.fetcher });
      expect(result.error).toBeInstanceOf(ApiFailure);
      expect((result.error as ApiFailure).code).toBe("unavailable");
      expect(result.trace.crossed).toEqual([]);
    }

    // X の世代の自分の封を持たない読み手（鍵を裏取りできない）は観測を作れない。
    const page = await reader().api.request<SyncRecords>("GET", xPath);
    const seen = page.records[0];
    if (seen === undefined) throw new Error("no X");
    const keyless = structuredClone(previous);
    keyless.wrap = undefined;
    keyless.state = undefined;
    const noKey: Observed = await observeRepair(reader(), keyless, seen);
    expect(noKey.kind).toBe("key");
    // 正しい P の行なら観測になる。X は観測した位置そのもの。
    const real = await observeRepair(reader(), structuredClone(previous), seen);
    if (real.kind !== "observed") throw new Error(`expected an observation: ${real.kind}`);
    expect(real.observation.failed).toEqual(x);
    expect(wasm).toBeDefined();

    // X は正当でページの末尾の head だけが合わない（Y の前の行で Y を読む）: 観測にしない。
    const { beforeY } = required();
    const tail = rewriting(required().server, (path, body) => {
      if (path !== `/v1/sync/records/after/${beforeY.head.seq}`) return body;
      const head = body as SyncRecords;
      return {
        records: head.records.slice(0, 1),
        head: { seq: beforeY.head.seq + 1, hash: "00".repeat(32) },
      };
    });
    const mismatch = await readFrom(beforeY, { fetcher: tail.fetcher });
    expect(mismatch.error).toBeDefined();
    expect(mismatch.trace.stopped).toBeUndefined();
  },
  120_000,
);

test.skipIf(!available)(
  "R-c2 5 and 9: the search skips the ordinary checkpoint and rejects a modified range or H+1",
  async () => {
    const { previous, published, ordinary, h, server } = required();
    // 範囲の後の記録（X の後）の暗号文を変える: R-c1 の口が拒否し、止まったまま（X の後の失敗は観測にしない）。
    const laterRecord = rewriting(server, (path, body) => {
      if (!path.startsWith("/v1/sync/records/after/")) return body;
      const page = body as SyncRecords;
      return {
        ...page,
        records: page.records.map((entry) =>
          entry.kind === "record" && entry.record.header.seq === h.seq
            ? { ...entry, record: { ...entry.record, ciphertext: `${entry.record.ciphertext}AA` } }
            : entry,
        ),
      };
    });
    const range = await readFrom(previous, { fetcher: laterRecord.fetcher });
    expect(range.error).toBeDefined();
    expect(range.trace.stopped?.observed.kind).toBe("observed");
    expect(range.trace.crossed).toEqual([]);

    // H+1 の部品を一つ変える（grant や本文の改変）: 部品の root で落ち、止まったまま。
    const part = rewriting(server, (path, body) => {
      if (path !== `/v1/sync/checkpoints/${published.seq}/parts/0`) return body;
      const value = body as { data: string };
      const data =
        value.data.at(-2) === "A"
          ? `${value.data.slice(0, -2)}B${value.data.at(-1)}`
          : `${value.data.slice(0, -2)}A${value.data.at(-1)}`;
      return { ...value, data };
    });
    const modified = await readFrom(previous, { fetcher: part.fetcher });
    expect(modified.error).toBeDefined();
    expect(modified.trace.crossed).toEqual([]);

    // 正直な読み手: 通常の checkpoint（範囲の中）の部品も読み、飛ばして H+1 で越える。
    const honest = rewriting(server);
    const crossed = await readFrom(previous, { fetcher: honest.fetcher });
    expect(crossed.error).toBeUndefined();
    expect(crossed.trace.crossed.map((item) => item.head)).toEqual([published]);
    expect(honest.seen).toContain(`/v1/sync/checkpoints/${ordinary.seq}/wraps`);
    expect(crossed.row.head.seq).toBeGreaterThanOrEqual(published.seq);
    expect(crossed.row.state).toBeDefined();
    expect(crossed.row.checkpoint?.head.seq).toBeGreaterThanOrEqual(published.seq);
  },
  120_000,
);

test.skipIf(!available)(
  "R-c2 10: requiredHead inside X..H is rejected, and P or H+1 is matched strictly",
  async () => {
    const { previous, x, ordinary, h, published } = required();
    for (const inside of [x, ordinary, h]) {
      const result = await readFrom(previous, { requiredHead: inside });
      expect(result.error).toBeDefined();
      expect(result.error).not.toBeInstanceOf(ApiFailure);
    }
    // 同じ位置で hash だけ違う head も拒否する（厳密な照合）。
    const wrongHash = await readFrom(previous, {
      requiredHead: { seq: published.seq, hash: "00".repeat(32) },
    });
    expect(wrongHash.error).toBeDefined();
    for (const head of [previous.head, published]) {
      const result = await readFrom(previous, { requiredHead: head });
      expect(result.error).toBeUndefined();
      expect(result.trace.crossed.map((item) => item.head)).toEqual([published]);
    }
  },
  120_000,
);

test.skipIf(!available)(
  "R-c2 item 62: a device that read X..H as valid stops at H+1 and is told to register again",
  async () => {
    const { previous, wasm, second, server, x } = required();
    // 保存済みの head が範囲の中（X を正当と読んだ）で、状態を持つ端末を作る。
    const row = structuredClone(previous);
    const page = await reader().api.request<SyncRecords>(
      "GET",
      `/v1/sync/records/after/${previous.head.seq}`,
    );
    const first = page.records[0];
    if (first?.kind !== "record") throw new Error("no X record");
    const anchor = wasm.TrustAnchor.fromBytes(row.anchor);
    try {
      const next = anchor.extend([first.record.header], row.members);
      try {
        row.head = next.head;
        row.anchor = next.toBytes();
      } finally {
        next.free();
      }
    } finally {
      anchor.free();
    }
    expect(row.head).toEqual(x);
    const direct = await readFrom(row);
    expect(direct.error).toBeInstanceOf(RepairReregister);
    expect(failure(direct.error)).toEqual({ result: "unavailable", reason: "reregister" });

    // 保存した行からの catchUp も、同じ理由で止まり、画面の文は L73 の再登録の案内になる。
    // （second の保存を一時的にこの行にし、後で P に戻す。）
    const identity = second.identity;
    const options = {
      wasm,
      api: new ApiClient(server.publicOrigin, 2, second.key, server.forward),
      db: second.rt.db,
      key: second.key,
      accountId: second.accountId,
      anchor: identity.anchor,
      signerKey: identity.signer.groupKey,
    };
    const store = new LogStore(scope(options));
    expect(await store.save(previous.head, row)).toBe(true);
    try {
      const log = openPermissionLog(options);
      expect(await log.catchUp()).toEqual({ result: "unavailable", reason: "reregister" });
      expect(log.diagnostic?.()?.reason).toBe("reregister");
      // 範囲の内の保存済みの head を照合情報として添えない（キットは範囲の内の requiredHead を拒否する）。
      expect(log.diagnostic?.()?.verifiedHead).toBeUndefined();
      expect((await savedRow(second)).head).toEqual(x);
    } finally {
      expect(await store.save(row.head, previous)).toBe(true);
    }
    expect(describeError(new PermissionLogStopped("reregister"))).toBe(REPAIR_REREGISTER);
  },
  120_000,
);

test.skipIf(!available)(
  "R-c2 item 62 (fix 1): the guidance follows the signed P, not the reader's keys",
  async () => {
    const { previous, wasm, second, h } = required();
    // 鍵を持たない読み手で、公開部分だけで H まで読んだアンカー（X より後のアンカー）。
    const outsider = wasm.DeviceKey.generate();
    try {
      const publicReader = { ...reader(), key: outsider };
      const toH = firstLocalLog(wasm, second.identity.anchor);
      await readLatest({ ...publicReader, api: until(publicReader.api, h) }, toH, 0, undefined, h);
      expect(toH.head).toEqual(h);
      expect(toH.state).toBeUndefined();
      // 例 1: H のアンカーから始めた端末は、状態が無くても再登録の案内になる（アンカーが X より後）。
      const fromH = firstLocalLog(wasm, toH.anchor);
      const anchored = await readLatest(publicReader, fromH, 0).then(
        () => null,
        (error: unknown) => error,
      );
      expect(anchored).toBeInstanceOf(RepairReregister);
    } finally {
      outsider.free();
    }
    // 例 2: P から始め、X の世代の封を持たずに X を公開部分だけで通り、範囲の中の checkpoint で状態を得た端末は、
    // X を正当と読んでいない（保存済みの head は P）。再登録ではなく、汎用の停止のまま。
    const keyless = structuredClone(previous);
    keyless.wrap = undefined;
    keyless.state = undefined;
    const passed = await readFrom(keyless);
    expect(passed.error).toBeDefined();
    expect(passed.error).not.toBeInstanceOf(RepairReregister);
    expect(failure(passed.error)).toEqual({ result: "unavailable", reason: "verification" });
  },
  120_000,
);

/** 停止の結果（再登録の案内か、汎用の停止の理由か）。 */
function outcome(result: { error?: unknown }) {
  return result.error instanceof RepairReregister ? "reregister" : failure(result.error);
}

test.skipIf(!available)(
  "R-c2 item 62 (fix 2): a saved head must be after P, an anchor alone after X",
  async () => {
    const { previous, wasm, second, x, ordinary } = required();
    const generic = { result: "unavailable", reason: "verification" };
    // アンカーだけの端末（保存済みの行が無い）。鍵を持たない読み手で、公開部分だけで各位置のアンカーを作る。
    const outsider = wasm.DeviceKey.generate();
    try {
      const publicReader = { ...reader(), key: outsider };
      const anchorAt = async (at: SyncHead) => {
        const row = firstLocalLog(wasm, second.identity.anchor);
        await readLatest(
          { ...publicReader, api: until(publicReader.api, at) },
          row,
          0,
          undefined,
          at,
        );
        expect(row.head).toEqual(at);
        return row.anchor;
      };
      const fromAnchor = async (at: SyncHead) => {
        const row = firstLocalLog(wasm, await anchorAt(at));
        expect(row.epoch).toBe(-1);
        return readLatest(publicReader, row, 0).then(
          () => ({}),
          (error: unknown) => ({ error }),
        );
      };
      expect(outcome(await fromAnchor(previous.head))).toEqual(generic);
      expect(outcome(await fromAnchor(x))).toEqual(generic);
      expect(outcome(await fromAnchor(ordinary))).toBe("reregister");
    } finally {
      outsider.free();
    }
    // 保存済みの head（この端末が検証して保存した位置）。P は対象外、X とその一つ後は対象。
    const keyless = structuredClone(previous);
    keyless.wrap = undefined;
    keyless.state = undefined;
    expect(outcome(await readFrom(keyless))).toEqual(generic);
    const savedX = structuredClone(previous);
    const page = await reader().api.request<SyncRecords>(
      "GET",
      `/v1/sync/records/after/${previous.head.seq}`,
    );
    const first = page.records[0];
    if (first?.kind !== "record") throw new Error("no X record");
    const anchor = wasm.TrustAnchor.fromBytes(savedX.anchor);
    try {
      const next = anchor.extend([first.record.header], savedX.members);
      try {
        savedX.head = next.head;
        savedX.anchor = next.toBytes();
      } finally {
        next.free();
      }
    } finally {
      anchor.free();
    }
    expect(savedX.head).toEqual(x);
    expect(outcome(await readFrom(savedX))).toBe("reregister");
    const savedAfterX = structuredClone(savedX);
    await readLatest(
      { ...reader(), api: until(reader().api, ordinary) },
      savedAfterX,
      0,
      undefined,
      ordinary,
    );
    expect(savedAfterX.head).toEqual(ordinary);
    expect(outcome(await readFrom(savedAfterX))).toBe("reregister");
  },
  120_000,
);

test.skipIf(!available)(
  "R-c2 8 (contract 6): an X the current rules can read is never an observation",
  async () => {
    const { previous, beforeY, wasm, server, x, ordinary } = required();
    // 正当な記録 Y を、Y の前の行に当てる: 現行の規則で読めるので観測にしない。
    const yPage = await reader().api.request<SyncRecords>(
      "GET",
      `/v1/sync/records/after/${beforeY.head.seq}`,
    );
    const y = yPage.records[0];
    if (y === undefined) throw new Error("no Y");
    expect((await observeRepair(reader(), structuredClone(beforeY), y)).kind).toBe("readable");

    // 敵対的なサーバ: 正当な checkpoint（範囲の中の通常の checkpoint）の部品を、一回目だけ壊して渡す。読取りは
    // 通信以外の理由で落ちるが、取り直した二回は正しく、X だけの再生が通る。観測にせず、越えず、P の行を変えない。
    const savedX = structuredClone(previous);
    const page = await reader().api.request<SyncRecords>(
      "GET",
      `/v1/sync/records/after/${previous.head.seq}`,
    );
    const first = page.records[0];
    if (first?.kind !== "record") throw new Error("no X record");
    const anchor = wasm.TrustAnchor.fromBytes(savedX.anchor);
    try {
      const next = anchor.extend([first.record.header], savedX.members);
      try {
        savedX.head = next.head;
        savedX.anchor = next.toBytes();
      } finally {
        next.free();
      }
    } finally {
      anchor.free();
    }
    expect(savedX.head).toEqual(x);
    const corrupted = rewriting(server, (path, body, count) => {
      if (path !== `/v1/sync/checkpoints/${ordinary.seq}/parts/0` || count > 1) return body;
      const part = body as { data: string };
      const last = part.data.at(-2) === "A" ? "B" : "A";
      return { ...part, data: `${part.data.slice(0, -2)}${last}${part.data.at(-1)}` };
    });
    const result = await readFrom(savedX, { fetcher: corrupted.fetcher });
    expect(result.error).toBeDefined();
    expect(result.error).not.toBeInstanceOf(ApiFailure);
    expect(result.trace.stopped?.observed.kind).toBe("readable");
    expect(result.trace.stopped?.previous).toEqual(savedX);
    expect(result.trace.crossed).toEqual([]);
  },
  120_000,
);

test.skipIf(!available)(
  "R-c2 1: the honest browser keeps P on a failed fetch or a save race, then saves H+1 and resumes",
  async () => {
    const { second, server, wasm, previous, published } = required();
    const identity = second.identity;
    const options = (fetcher: typeof fetch) => ({
      wasm,
      api: new ApiClient(server.publicOrigin, 2, second.key, fetcher),
      db: second.rt.db,
      key: second.key,
      accountId: second.accountId,
      anchor: identity.anchor,
      signerKey: identity.signer.groupKey,
    });
    const wrapsPath = `/v1/sync/checkpoints/${published.seq}/wraps`;
    // 保存の前の失敗（H+1 の封が 503）: P の行を保つ。
    const held = rewriting(server, (path, body) => (path === wrapsPath ? unavailable() : body));
    const failed = await openPermissionLog(options(held.fetcher)).catchUp();
    expect(failed).toEqual({ result: "unavailable", reason: "transport" });
    expect((await savedRow(second)).head).toEqual(previous.head);

    // 保存の競合: 別の読み手（SW）が先に H+1 を保存した。条件付きの保存は上書きせず、読み直して続ける。
    let raced = 0;
    const settled: typeof fetch = async (input, init) => {
      const path = new URL(requestUrl(input)).pathname;
      if (path === wrapsPath && raced === 0) {
        raced += 1;
        const store = new LogStore(scope(options(server.forward)));
        const stored = await store.read();
        if (stored === undefined) throw new Error("no saved log");
        const copy = structuredClone(stored);
        await readLatest(reader(), copy, 0);
        expect(await store.save(stored.head, copy)).toBe(true);
      }
      return server.forward(input, init);
    };
    const log = openPermissionLog(options(settled));
    const resumed = await log.catchUp();
    if (resumed.result !== "current") throw new Error(`catch-up: ${resumed.result}`);
    expect(raced).toBe(1);
    expect(resumed.snapshot.head.seq).toBeGreaterThanOrEqual(published.seq);
    // H+1 は確定の履歴を持ち越し、その印も通常の経路と同じ検査に通った。
    expect(resumed.snapshot.shared?.history.has(required().jobId)).toBe(true);
    expect((await savedRow(second)).head.seq).toBeGreaterThanOrEqual(published.seq);
    // 署名と設定の変更を再開する（新しい世代の記録を書ける）。
    const secret = await log.issueBunkerSecret(resumed.snapshot, {
      signKinds: [1],
      crypto: [],
    });
    expect(secret.result).toBe("appended");
    const clientKey = wasm.DeviceKey.generate();
    const client = clientKey.publicKey;
    clientKey.free();
    await connectClient(second, client);
    const after = await second.log.catchUp();
    if (after.result !== "current") throw new Error(`catch-up: ${after.result}`);
    expect(after.snapshot.clients.get(client)?.connected).toBe(true);
  },
  120_000,
);

test.skipIf(!available)(
  "R-c2 5 and 9: a reader that stops at another position (Y) skips the H+1 of X and stays stopped",
  async () => {
    const { beforeY, previous, published, secret, server } = required();
    // この読み手だけ Y を読めない（同じ秘密を既に持つ）。観測は Y で、H+1 の previous・failed と合わない。
    const wrong = structuredClone(beforeY);
    wrong.state?.secrets.add(secret);
    const seen = rewriting(server);
    const result = await readFrom(wrong, { fetcher: seen.fetcher });
    expect(result.error).toBeDefined();
    const stopped = result.trace.stopped;
    if (stopped?.observed.kind !== "observed") throw new Error("expected an observation at Y");
    expect(stopped.observed.observation.failed.seq).toBe(previous.head.seq);
    expect(result.trace.crossed).toEqual([]);
    // 探索は H+1 を候補にせず、その後（4.7 の世代の公開）まで読み進めた。
    expect(seen.seen).toContain(`/v1/sync/checkpoints/${published.seq}/wraps`);
    const later = seen.seen.flatMap((path) => {
      const match = /^\/v1\/sync\/checkpoints\/(\d+)\/wraps$/u.exec(path);
      return match?.[1] === undefined ? [] : [Number(match[1])];
    });
    expect(Math.max(...later)).toBeGreaterThan(published.seq);
  },
  120_000,
);

test.skipIf(!available)(
  "R-c2 4 and 9: N rejects an anchor after P, then publishes with the past H+1 anchor",
  async () => {
    const { server, wasm, kits, n, second, previous, published } = required();
    // 一回目の N が二回目の X を書く（T2 は N だけ）。
    const nApi = v2(server, n.key);
    const author = { api: nApi, key: n.key, accountId: second.accountId };
    const p2 = await headAfter(second);
    await appendMarked(author, p2, Uint8Array.of(0x7b));
    const { head: h2, anchor: laterAnchor } = await rotateMarked(author, await headAfter(second));
    expect(headOfAnchor(wasm, laterAnchor)).toEqual(h2);
    expect(h2.seq).toBeGreaterThan(p2.seq);
    expect(await second.log.catchUp()).toEqual({ result: "unavailable", reason: "verification" });

    const kitDb = freshDb();
    const repairOpened = await RepairKit.open(
      wasm,
      kitDb,
      server.publicOrigin,
      kits.later,
      server.forward,
      2,
    );
    if (repairOpened.kind !== "failed") throw new Error("expected a diagnosed failure");
    // K は過去の H+1 を越えてから X2 で止まり、N には今回の P 以下で最後の H+1 のアンカーを渡す。
    expect(repairOpened.kit.diagnosis.previous.head).toEqual(p2);
    expect(headOfAnchor(wasm, repairOpened.kit.diagnosis.anchor)).toEqual(published);
    repairOpened.kit.free();
    const second2 = await runRepair(server, kits.later, kitDb, laterAnchor);
    expect(second2.published.seq).toBe(h2.seq + 1);
    required().dbs.push(second2.n.db);
    second2.n.key.free();

    const live = await second.log.catchUp();
    if (live.result !== "current") throw new Error(`catch-up: ${live.result}`);
    expect(live.snapshot.head.seq).toBeGreaterThanOrEqual(second2.published.seq);
    // P1 の行から読むと、二回の復旧を続けて越える。
    const both = await readFrom(previous);
    expect(both.error).toBeUndefined();
    expect(both.trace.crossed.map((item) => item.head)).toEqual([published, second2.published]);
  },
  240_000,
);

function isSessionStart(input: string | URL | Request, init?: RequestInit): boolean {
  return new URL(requestUrl(input)).pathname === "/v1/sessions" && init?.method === "POST";
}

// F4（R-b 追補 5、docs/i6-log-repair.md「権限と一回性」）: H+1 の後、最新の復旧 ID を持たない設定の写しは、開始の要求も
// 追記も送らずに片付き、L73 の文（開始の要求の続きを止め、写しを片付けた）を出す。結合の流れの中での回帰として残す。
test.skipIf(!available)(
  "F9 L78 rejects a settings copy without the latest repair ID after H+1",
  async () => {
    const { server, second, wasm, published } = required();
    const settings = settingsOf(second);
    const resumed = await second.log.catchUp();
    if (resumed.result !== "current") throw new Error("expected the honest reader to resume");
    expect(resumed.snapshot.head.seq).toBeGreaterThanOrEqual(published.seq);
    const latest = resumed.snapshot.repair;
    if (latest === undefined) throw new Error("expected the latest repair ID after H+1");
    expect(latest.seq).toBeGreaterThanOrEqual(published.seq);

    const key = wasm.DeviceKey.generate();
    const client = key.publicKey;
    key.free();
    await connectClient(second, client);
    const row = (await listClients(settings)).find((entry) => entry.client === client);
    if (!row?.session) throw new Error("expected an existing session");
    let interrupted = false;
    const offline = new ApiClient(server.publicOrigin, 2, second.key, (input, init) => {
      if (!isSessionStart(input, init)) return server.forward(input, init);
      interrupted = true;
      return Promise.reject(new Error("fixture: session start lost before delivery"));
    });
    await expect(
      approveClient(
        { ...settings, api: offline },
        client,
        "reauthorize",
        { signKinds: [1, 7], crypto: [] },
        { basis: row.startBasis, generation: row.session.generation },
      ),
    ).rejects.toBeDefined();
    expect(interrupted).toBe(true);
    const copy = loadPending(settings).find((entry) => entry.client === client);
    if (copy === undefined) throw new Error("expected a stored session start");
    expect(copy.stage).toBe("http");
    // 製品が H+1 の後に作る写しは、最新の復旧 ID を持つ。
    expect(copy.repair).toEqual(latest);
    // 束縛の前の製品が作った写し（ID の欄の無い版 2）に戻す。
    const { repair: _repair, ...stripped } = copy;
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
    const storageKey = `rime.settings-approval/2/${copy.accountId}/${copy.operationId}`;
    const raw = JSON.stringify(stripped);

    let sent = 0;
    const online = new ApiClient(server.publicOrigin, 2, second.key, (input, init) => {
      if (!isSessionStart(input, init)) return server.forward(input, init);
      sent += 1;
      return Promise.reject(new Error("fixture: prevent delivery of the old settings copy"));
    });
    const onlineSettings = { ...settings, api: online };
    // 古いタブや保存の戻りが同じ写しを書き直しても（再送）、同じく送らずに片付く。
    for (const attempt of ["first", "again"]) {
      localStorage.setItem(storageKey, raw);
      const headBefore = await headAfter(second);
      const failures: unknown[] = [];
      const thrown = await resumeApprovals(onlineSettings, (_, cause) => {
        failures.push(cause);
      }).then(
        (count) => count,
        (cause: unknown) => cause,
      );
      expect({ attempt, sent }).toEqual({ attempt, sent: 0 });
      expect(thrown).toBeInstanceOf(ApprovalRepaired);
      expect(failures).toEqual([expect.any(ApprovalRepaired)]);
      const [stopped] = failures;
      expect(stopped).toMatchObject({
        operationId: copy.operationId,
        stage: "http",
        removed: true,
      });
      // 追記もしない（仮記録の書き直し・確定・取り消しのどれも）。
      expect((await headAfter(second)).seq).toBe(headBefore.seq);
      // 写しは片付いた。
      expect(localStorage.getItem(storageKey)).toBeNull();
      expect(loadPending(settings).some((entry) => entry.client === client)).toBe(false);
      // L73 の文: 開始の要求の続きを止め、写しを片付けたことだけを言う。
      if (!(stopped instanceof ApprovalRepaired)) throw new TypeError("expected ApprovalRepaired");
      const text = approvalFailureText(stopped, false);
      expect(text).toBe(repairedText(stopped));
      expect(text).toContain("最新のアカウントの復旧と結び付いていない");
      expect(text).toContain("開始の要求の続きは止めました");
      expect(text).toContain("この端末の操作の記録は片付けました");
      expect(await reapprovalOutcome(settings, stripped, stopped)).toBe("repaired");
    }
    const after = (await listClients(settings)).find((entry) => entry.client === client);
    expect(after?.session).toEqual(row.session);
    expect(after?.permissionsV2).toEqual(row.permissionsV2);
    expect(after?.permissionsV2?.signKinds ?? []).not.toContain(7);
  },
  80_000,
);

test.skipIf(!available)(
  "R-c2 8: an unmarked X is not an observation and the reader stays stopped",
  async () => {
    const { second, server, wasm } = required();
    const head = await headAfter(second);
    // Reproduce a historical server response with a genuinely signed unmarked record.
    const { wraps } = await second.api.request<{ wraps: Parameters<Wasm["openWrap"]>[2][] }>(
      "GET",
      "/v1/sync/keys/self",
    );
    const wrap = wraps.at(-1);
    if (!wrap) throw new Error("no epoch keys");
    const row = await savedRow(second);
    const keys = wasm.openWrap(second.key, second.accountId, wrap);
    const anchor = wasm.TrustAnchor.fromBytes(row.anchor);
    try {
      const record = wasm.sealRecord(
        second.key,
        keys,
        { after: head, created_at: second.api.now(), unique_tags: [] },
        Uint8Array.of(0x7b),
      );
      const next = anchor.extend([record.header]);
      try {
        const response = { head: next.head, records: [{ kind: "record", record }] };
        const { fetcher } = rewriting(server, (path, body) =>
          path === `/v1/sync/records/after/${head.seq}` ? response : body,
        );
        const result = await readFrom(row, { fetcher });
        expect(result.error).toBeDefined();
        expect(result.trace.stopped?.observed.kind).toBe("rules");
      } finally {
        next.free();
      }
    } finally {
      anchor.free();
      keys.free();
    }
    expect((await savedRow(second)).head).toEqual(row.head);
  },
  120_000,
);
