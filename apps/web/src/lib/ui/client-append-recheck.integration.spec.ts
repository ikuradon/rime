/* oxlint-disable eslint/max-lines-per-function, eslint/max-lines, import/max-dependencies -- each case walks a real server through an ambiguous append, the log and another tab */
// oxlint-disable vitest/no-conditional-in-test -- fault injection selects the HTTP step and the log record
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import {
  available,
  launchDeviceServer,
  requestUrl,
  type DeviceServer,
} from "../account/integration-support.ts";
import { ApiClient, opId } from "../api/index.ts";
import { decide, type Nip46Request } from "../policy/index.ts";
import { sharedProposal } from "../signer/shared-proposal.ts";
import type { LogDecision, PermissionLog } from "../sync/index.ts";
import { snapshotOf } from "./client-settings.ts";
import {
  NarrowedOnly,
  revokeRange,
  revokeScope,
  saveGrant,
  setSignKind,
  SingleUnsettled,
} from "./client-permissions.ts";
import type { PendingApproval } from "./client-pending.ts";
import {
  ApprovalStopped,
  approveClient,
  CancelPending,
  continueApproval,
  listClients,
  loadPending,
  reapprovalOutcome,
  restrictClient,
  resumeApprovals,
  type ClientSettings,
} from "./clients.ts";
import { connected } from "./clients-logout-test-support.ts";
import { required, storage, stubStorage } from "./flow-support.ts";
import * as pr1 from "./pr1-reader/client-approval.ts";
import * as pr1Pending from "./pr1-reader/client-pending.ts";
import { shownAt } from "./session-support.ts";

/*
 * I3b-2t PR-2（設計 5.1.1 の F3、R1 の「P が分からない段階」、R5 の保存の失敗）を実サーバで確かめる。
 * - 仮記録（approve_session）の追記のあいまいな失敗（応答の喪失・届かない）は、`sentHead`（送った時点の検証済みの head）の
 *   厳密な後続（sentHead.seq + 1、親が sentHead）の記録で確かめる。同じ写しの再送は、二重の記録・二重の付与を生まない。
 * - 取り消し（cancel_session）の追記の応答を失ったら、同じ記録を同じ H に送り直し、H + 1 の同じ内容で確かめる（R1(a)）。
 * - 2 段の縮小の 1 段目（restrict revoke）の応答を失ったら、同じ照合で確かめる（L-c）。
 * - 保存を書けない（写しを失う）ときは、操作ごとのメモリの写しで、照合と取り消しを続ける。
 */

beforeEach(stubStorage);
afterEach(() => {
  vi.unstubAllGlobals();
});

const userKey = "ee".repeat(32);
const peer = "12".repeat(32);
const v2Wide = {
  signKinds: [1, 6],
  legacyKindRanges: [{ from: 40_000, to: 50_000 }],
  crypto: [{ method: "nip44_encrypt" as const, peer }],
};
const v1Wide = {
  methods: ["get_public_key" as const, "sign_event" as const],
  kinds: [{ from: 1, to: 10 }],
};
const v1Kept = {
  methods: ["get_public_key" as const, "sign_event" as const],
  kinds: [{ from: 1, to: 5 }],
};
const range = { from: 40_000, to: 50_000 };

const sign = (kind: number): Nip46Request => ({
  id: `sign-${kind}`,
  method: "sign_event",
  event: { kind, created_at: 1, tags: [], content: "", pubkey: userKey },
});
const encrypt: Nip46Request = { id: "enc", method: "nip44_encrypt", peer, plaintext: "x" };

async function decision(settings: ClientSettings, client: string, request: Nip46Request) {
  const snapshot = await snapshotOf(settings.log);
  return settings.api.protocol === 2
    ? sharedProposal(snapshot, client, settings.signerKey, request, {
        now: settings.api.now(),
        userKey,
        relays: [],
      }).kind
    : decide(snapshot.clients.get(client), request).kind;
}

async function rowOf(settings: ClientSettings, client: string) {
  return required(
    (await listClients(settings)).find((row) => row.client === client),
    "client row",
  );
}

async function widened(server: DeviceServer, protocol: 1 | 2) {
  const { settings, client } = await connected(server, protocol);
  const row = await rowOf(settings, client);
  await approveClient(
    settings,
    client,
    "reauthorize",
    protocol === 2 ? v2Wide : v1Wide,
    shownAt(settings, row.session?.generation ?? 0),
    {
      permissions: required(protocol === 2 ? row.permissionsV2 : row.permissions, "shown"),
      connectionSeq: row.connectionSeq,
    },
  );
  return { settings, client, row: await rowOf(settings, client) };
}

function single(error: unknown): SingleUnsettled {
  if (!(error instanceof SingleUnsettled))
    throw new TypeError(`expected SingleUnsettled, got ${String(error)}`);
  return error;
}

function cancelPending(error: unknown): CancelPending {
  if (!(error instanceof CancelPending))
    throw new TypeError(`expected CancelPending, got ${String(error)}`);
  return error;
}

function narrowedOnly(error: unknown): NarrowedOnly {
  if (!(error instanceof NarrowedOnly))
    throw new TypeError(`expected NarrowedOnly, got ${String(error)}`);
  return error;
}

function isStart(input: string | URL | Request, options?: RequestInit): boolean {
  return new URL(requestUrl(input)).pathname === "/v1/sessions" && options?.method === "POST";
}

/** 同じ端末の鍵で、通信だけを差し替えた設定（別のタブ・注入の観測）。 */
function withTransport(
  settings: ClientSettings,
  server: DeviceServer,
  hook: (input: string | URL | Request, options?: RequestInit) => Promise<Response | null>,
): ClientSettings {
  const api = new ApiClient(
    settings.api.origin,
    settings.api.signer,
    async (input, options) => (await hook(input, options)) ?? server.forward(input, options),
    server.address,
    settings.api.protocol,
  );
  return { ...settings, api };
}

/** 送った開始の要求を数える設定。`refuse` を返すと、その応答で断る（サーバには届かない）。 */
function countingStarts(
  settings: ClientSettings,
  server: DeviceServer,
  refuse?: () => Response | null,
) {
  const starts: number[] = [];
  const tab = withTransport(settings, server, (input, options) => {
    if (!isStart(input, options)) return Promise.resolve(null);
    starts.push(starts.length);
    return Promise.resolve(refuse?.() ?? null);
  });
  return { tab, starts };
}

const rejection = (code: string, status: number) =>
  Response.json({ error: { code, message: code } }, { status });

/**
 * `kind` の追記の結果を、あいまいにする（appendDecision が unavailable を返す）。`landed` は、サーバで確定した
 * その kind の追記の数（応答を失った分も数える。二重の記録が無いことの観測）。
 * - lost: 最初の一回だけ、サーバには届いて確定し、応答（と追記のあとの照合）を失う。
 * - unsent: 最初の一回だけ、届かない。失敗を返す前に `between`（別のタブの操作。head が進む）を挟む。
 * - down: `up()` を呼ぶまで、この kind の追記はずっと届かない（照合の送り直しも）。
 */
function ambiguousAppend(
  settings: ClientSettings,
  kind: LogDecision["kind"],
  mode: "lost" | "unsent" | "down",
  between?: () => Promise<unknown>,
) {
  const { log } = settings;
  const failed: number[] = [];
  const landed: number[] = [];
  let down = mode === "down";
  const lossy: PermissionLog = {
    ...log,
    catchUp: log.catchUp.bind(log),
    issueBunkerSecret: log.issueBunkerSecret.bind(log),
    rotateEpoch: log.rotateEpoch.bind(log),
    async appendDecision(after, entry) {
      const inject = entry.kind === kind && (mode === "down" ? down : failed.length === 0);
      if (!inject) {
        const reply = await log.appendDecision(after, entry);
        if (entry.kind === kind && reply.result === "appended") landed.push(reply.seq);
        return reply;
      }
      failed.push(after.head.seq);
      if (mode === "lost") {
        const reply = await log.appendDecision(after, entry);
        if (reply.result !== "appended") throw new Error(`expected appended, got ${reply.result}`);
        landed.push(reply.seq);
      } else await between?.();
      return { result: "unavailable", reason: "transport" } as const;
    },
  };
  return {
    settings: { ...settings, log: lossy },
    failed,
    landed,
    up: () => {
      down = false;
    },
  };
}

/** 書き込みだけが失敗する保存（読みは通る。写しを書けない＝写しを失う）。 */
function unwritableStorage(): NonNullable<ClientSettings["pending"]> {
  return {
    getItem: (key) => storage.get(key) ?? null,
    key: (index) => [...storage.keys()][index] ?? null,
    get length() {
      return storage.size;
    },
    setItem() {
      throw new Error("quota");
    },
    removeItem: (key) => {
      storage.delete(key);
    },
  };
}

async function pendingApprovals(settings: ClientSettings): Promise<string[]> {
  return [...(await snapshotOf(settings.log)).pending.values()]
    .filter(({ record }) => record.kind === "approve_session")
    .map(({ record }) => ("operationId" in record ? record.operationId : ""));
}

/** 操作 X の付与がログで起きたか（確定でだけ、接続の位置が X の仮記録の位置になる）。 */
async function grantedAt(settings: ClientSettings, client: string, at: number): Promise<boolean> {
  const snapshot = await snapshotOf(settings.log);
  return snapshot.connectionSeq?.(client) === at;
}

// ───── L-a: 仮記録の追記のあいまいな失敗 ─────

test.skipIf(!available)(
  "L-a shared (API 2): the provisional record landed but its reply was lost; the strict successor of sentHead proves it, and the re-approval completes once",
  async () => {
    const server = await launchDeviceServer(1, undefined, { RIME_JOB_PROTOCOL: "shared" });
    try {
      const { settings, client, row } = await widened(server, 2);
      const lossy = ambiguousAppend(settings, "approve_session", "lost");
      const { tab, starts } = countingStarts(lossy.settings, server);
      const result = await revokeRange(tab, row, range).catch((error: unknown) => error);
      // main: P が分からないので「確かめられません」（unknown）で止まり、仮記録はログに未解決のまま残る。
      expect(result).toBe("reapproved");
      expect(lossy.failed).toHaveLength(1);
      // 同じ写しの照合は、二重の記録を書かない。開始の要求も一度だけ。
      expect(lossy.landed).toHaveLength(1);
      expect(starts).toHaveLength(1);
      expect(await pendingApprovals(settings)).toEqual([]);
      expect(loadPending(settings)).toEqual([]);
      expect(await grantedAt(settings, client, required(lossy.landed[0], "P"))).toBe(true);
      // 付与されるのは残す範囲だけ。取り消した範囲は戻らない。
      expect(await decision(settings, client, sign(6))).toBe("allow");
      expect(await decision(settings, client, encrypt)).toBe("allow");
      expect(await decision(settings, client, sign(45_000))).toBe("ask");
    } finally {
      await server.close();
    }
  },
  90_000,
);

test.skipIf(!available)(
  "L-a legacy (API 1): a provisional record that never reached the server while the head stayed at sentHead is sent again to the same head, once",
  async () => {
    const server = await launchDeviceServer(1);
    try {
      const { settings, client, row } = await widened(server, 1);
      const lossy = ambiguousAppend(settings, "approve_session", "unsent");
      const { tab, starts } = countingStarts(lossy.settings, server);
      const result = await saveGrant(tab, row, v1Kept).catch((error: unknown) => error);
      // main: unknown。PR-2: head が sentHead のままなので、同じ条件つきの追記を送り直す（F3）。
      expect(result).toBe("reapproved");
      expect(lossy.failed).toHaveLength(1);
      expect(lossy.landed).toHaveLength(1);
      expect(starts).toHaveLength(1);
      expect((await rowOf(settings, client)).permissions).toEqual(v1Kept);
      expect(await decision(settings, client, sign(7))).toBe("deny");
    } finally {
      await server.close();
    }
  },
  90_000,
);

test.skipIf(!available)(
  "L-a shared (API 2): a provisional record that never reached the server, after another tab moved the head, is reported as not recorded and is never written",
  async () => {
    const server = await launchDeviceServer(1, undefined, { RIME_JOB_PROTOCOL: "shared" });
    try {
      const { settings, client, row } = await widened(server, 2);
      // 届かなかったあいだに、別のタブが kind 1 を取り消す（sentHead.seq + 1 は別の記録になる）。
      const lossy = ambiguousAppend(settings, "approve_session", "unsent", () =>
        revokeScope(settings, client, { signKind: 1 }),
      );
      const { tab, starts } = countingStarts(lossy.settings, server);
      const failure = narrowedOnly(
        await revokeRange(tab, row, range).catch((error: unknown) => error),
      );
      // main: unknown。PR-2: sentHead の厳密な後続は別の記録なので、X は書かれておらず、もう書かれない。
      expect(failure.state).toBe("not_recorded");
      expect(failure.pending).toBe(false);
      expect(lossy.landed).toEqual([]);
      expect(starts).toEqual([]);
      expect(loadPending(settings)).toEqual([]);
      // 再開しても、仮記録を書かない。許可は取り消したまま。
      await resumeApprovals(lossy.settings);
      expect(lossy.landed).toEqual([]);
      expect(await pendingApprovals(settings)).toEqual([]);
      expect(await decision(settings, client, sign(6))).toBe("ask");
      expect(await decision(settings, client, sign(45_000))).toBe("ask");
    } finally {
      await server.close();
    }
  },
  90_000,
);

test.skipIf(!available)(
  "L-a shared (API 2): a provisional record that cannot be checked stays unconfirmed in a provisional copy; resuming later checks it, and a second tab's copy does not grant twice",
  async () => {
    const server = await launchDeviceServer(1, undefined, { RIME_JOB_PROTOCOL: "shared" });
    try {
      const { settings, client, row } = await widened(server, 2);
      const lossy = ambiguousAppend(settings, "approve_session", "down");
      const failure = narrowedOnly(
        await revokeRange(lossy.settings, row, range).catch((error: unknown) => error),
      );
      // main: unknown で写しが無い。PR-2: 未確認のまま、provisional の写し（sentHead つき）を残し、続けられる。
      expect(failure.state).toBe("unconfirmed");
      expect(failure.pending).toBe(true);
      const saved = loadPending(settings);
      expect(saved).toMatchObject([
        { stage: "provisional", client, sentHead: { seq: required(lossy.failed[0], "sent") } },
      ]);
      const memory = required(failure.op, "the provisional memory copy");
      expect(memory.operationId).toBe(required(saved[0], "saved").operationId);
      expect(lossy.landed).toEqual([]);
      expect(await decision(settings, client, sign(6))).toBe("ask");

      // ログに届くようになってから再開する: head が sentHead のままなので、同じ追記を送り、確定まで進む。
      lossy.up();
      const { tab, starts } = countingStarts(lossy.settings, server);
      await expect(resumeApprovals(tab)).resolves.toBe(1);
      expect(lossy.landed).toHaveLength(1);
      expect(starts).toHaveLength(1);
      expect(loadPending(settings)).toEqual([]);
      // 別のタブのメモリの同じ写し（provisional）で続けても、二度目の仮記録も開始の要求も送らない。
      await continueApproval(tab, memory);
      expect(lossy.landed).toHaveLength(1);
      expect(starts).toHaveLength(1);
      expect(await reapprovalOutcome(tab, memory)).toBe("reapproved");
      expect(await decision(settings, client, sign(6))).toBe("allow");
      expect(await decision(settings, client, sign(45_000))).toBe("ask");
    } finally {
      await server.close();
    }
  },
  90_000,
);

// ───── R1(a): 取り消しの追記の応答の喪失 ─────

test.skipIf(!available)(
  "R1(a) legacy (API 1): a cancel whose reply was lost is sent again to the same head; the same content at H + 1 is the verified stop",
  async () => {
    const server = await launchDeviceServer(1);
    try {
      const { settings, client, row } = await widened(server, 1);
      const lossy = ambiguousAppend(settings, "cancel_session", "lost");
      // 開始の要求は conflict で断られる（サーバには届かない）。
      const { tab } = countingStarts(lossy.settings, server, () => rejection("conflict", 409));
      const failure = narrowedOnly(
        await saveGrant(tab, row, v1Kept).catch((error: unknown) => error),
      );
      // main: 取り消しの確定を確かめられず cancelling。PR-2: 同じ H への送り直しの tag_taken（H + 1）で止まった。
      expect(failure.state).toBe("stopped");
      expect(lossy.landed).toHaveLength(1);
      expect(loadPending(settings)).toEqual([]);
      expect(await pendingApprovals(settings)).toEqual([]);
      expect((await rowOf(settings, client)).permissions).toEqual({ methods: [], kinds: [] });
    } finally {
      await server.close();
    }
  },
  90_000,
);

// ───── L-c: 1 段目の restrict revoke の応答の喪失 ─────

test.skipIf(!available)(
  "L-c shared (API 2): the first-step revoke landed but its reply was lost; the strict successor proves it, and the re-approval goes on",
  async () => {
    const server = await launchDeviceServer(1, undefined, { RIME_JOB_PROTOCOL: "shared" });
    try {
      const { settings, client, row } = await widened(server, 2);
      const lossy = ambiguousAppend(settings, "restrict", "lost");
      const result = await revokeRange(lossy.settings, row, range).catch((error: unknown) => error);
      // main: 応答を失った revoke は unavailable で終わる（取り消したか分からない）。
      expect(result).toBe("reapproved");
      expect(lossy.landed).toHaveLength(1);
      expect(await decision(settings, client, sign(6))).toBe("allow");
      expect(await decision(settings, client, sign(45_000))).toBe("ask");
    } finally {
      await server.close();
    }
  },
  90_000,
);

test.skipIf(!available)(
  "L-c shared (API 2): a first-step revoke that never reached the server, after another tab moved the head, is reported as not recorded; nothing is re-approved",
  async () => {
    const server = await launchDeviceServer(1, undefined, { RIME_JOB_PROTOCOL: "shared" });
    try {
      const { settings, client, row } = await widened(server, 2);
      const lossy = ambiguousAppend(settings, "restrict", "unsent", () =>
        revokeScope(settings, client, { signKind: 1 }),
      );
      const failure = await revokeRange(lossy.settings, row, range).catch(
        (error: unknown) => error,
      );
      // main: unavailable。PR-2: この取り消しは記録されていない（recorded: false）。承認し直しも始めない。
      expect(failure).toMatchObject({ recorded: false, client });
      expect(lossy.landed).toEqual([]);
      expect(await pendingApprovals(settings)).toEqual([]);
      expect(loadPending(settings)).toEqual([]);
      expect(await decision(settings, client, sign(45_000))).toBe("allow");
      expect(await decision(settings, client, sign(1))).toBe("ask");
    } finally {
      await server.close();
    }
  },
  90_000,
);

// ───── R5: 写しを失った項目の後始末（保存を書けない） ─────

test.skipIf(!available)(
  "lost copy (API 1): an ambiguous provisional record with an unwritable storage keeps a memory copy; it cancels the operation after a conflict, and nothing is granted",
  async () => {
    const server = await launchDeviceServer(1);
    try {
      const { settings, client, row } = await widened(server, 1);
      const pending = unwritableStorage();
      const lossy = ambiguousAppend({ ...settings, pending }, "approve_session", "lost");
      const broken = ambiguousAppend(lossy.settings, "cancel_session", "down");
      const { tab, starts } = countingStarts(broken.settings, server, () =>
        rejection("conflict", 409),
      );
      const failure = narrowedOnly(
        await saveGrant(tab, row, v1Kept).catch((error: unknown) => error),
      );
      // main: P が分からないと写しも無く（op は undefined）、X はログに未解決のまま残る。
      expect(failure.op).toMatchObject({ stage: "cancel" });
      const memory = required(failure.op, "the memory copy of the lost operation");
      expect(failure.state).toBe("cancelling");
      expect(starts).toHaveLength(1);
      expect(storage.size).toBe(0);
      expect(await pendingApprovals(settings)).toEqual([memory.operationId]);

      // 取り消しが届くようになったら、メモリの写しで取り消しを確かめて止まる（保存は書けないまま）。
      broken.up();
      await expect(continueApproval(broken.settings, memory)).rejects.toMatchObject({
        operationId: memory.operationId,
      });
      expect(await reapprovalOutcome(broken.settings, memory)).toBe("stopped");
      expect(await pendingApprovals(settings)).toEqual([]);
      expect(await grantedAt(settings, client, required(lossy.landed[0], "P"))).toBe(false);
      expect((await rowOf(settings, client)).permissions).toEqual({ methods: [], kinds: [] });
    } finally {
      await server.close();
    }
  },
  90_000,
);

test.skipIf(!available)(
  "lost copy (API 2): a provisional record that cannot be checked and cannot be saved is continued from the memory copy, once",
  async () => {
    const server = await launchDeviceServer(1, undefined, { RIME_JOB_PROTOCOL: "shared" });
    try {
      const { settings, client, row } = await widened(server, 2);
      const pending = unwritableStorage();
      const lossy = ambiguousAppend({ ...settings, pending }, "approve_session", "down");
      const failure = narrowedOnly(
        await revokeRange(lossy.settings, row, range).catch((error: unknown) => error),
      );
      expect(failure.op).toMatchObject({ stage: "provisional" });
      const memory: PendingApproval = required(failure.op, "the provisional memory copy");
      expect(failure.state).toBe("unconfirmed");
      expect(storage.size).toBe(0);

      lossy.up();
      const { tab, starts } = countingStarts(lossy.settings, server);
      await continueApproval(tab, memory);
      // 同じメモリの写しで二度続けても、仮記録・開始の要求・付与は一度だけ。
      await continueApproval(tab, memory);
      expect(lossy.landed).toHaveLength(1);
      expect(starts).toHaveLength(1);
      expect(await grantedAt(settings, client, required(lossy.landed[0], "P"))).toBe(true);
      expect(await decision(settings, client, sign(6))).toBe("allow");
      expect(await decision(settings, client, sign(45_000))).toBe("ask");
    } finally {
      await server.close();
    }
  },
  90_000,
);

// ───── LogStore の中の照合（厳密な後続） ─────

test.skipIf(!available)(
  "successorOf: the verified log returns the record at sentHead.seq + 1 only when its parent is exactly sentHead",
  async () => {
    const server = await launchDeviceServer(1);
    try {
      const { settings, client } = await widened(server, 1);
      const revoke = (operationId: string) =>
        ({ kind: "restrict", client, effect: { kind: "revoke" }, operationId }) as const;
      const before = await snapshotOf(settings.log);
      const first = revoke(opId());
      expect((await settings.log.appendDecision(before, first)).result).toBe("appended");
      const record = revoke(opId());
      // 古い head への条件つきの追記は着かない（behind）。
      expect((await settings.log.appendDecision(before, record)).result).toBe("behind");
      const mid = await snapshotOf(settings.log);
      expect((await settings.log.appendDecision(mid, record)).result).toBe("appended");
      const after = await snapshotOf(settings.log);
      expect(after.successorOf?.(mid.head)).toEqual({
        kind: "record",
        seq: mid.head.seq + 1,
        record,
      });
      expect(after.successorOf?.(before.head)).toEqual({
        kind: "record",
        seq: before.head.seq + 1,
        record: first,
      });
      // 同じ位置で hash が違う head、まだ無い位置、head そのものの後続は返さない。
      expect(after.successorOf?.({ seq: mid.head.seq, hash: "00".repeat(32) })).toBeUndefined();
      expect(after.successorOf?.(after.head)).toBeUndefined();
    } finally {
      await server.close();
    }
  },
  60_000,
);

// ───── R5: PR-1 の読み手（固定の写し）と PR-2 の写しの共存 ─────

test.skipIf(!available)(
  "coexistence (API 1): a PR-1 http copy is continued once by the PR-2 reader; a PR-2 provisional copy is left alone by the PR-1 reader",
  async () => {
    const server = await launchDeviceServer(1);
    try {
      const { settings, client, row } = await widened(server, 1);
      // PR-1 の書き手: 2 段の縮小の開始の要求が一時的に断られ、版 1 の http の写しが残る。
      let refused = false;
      const pr1Tab = countingStarts(settings, server, () => {
        if (refused) return null;
        refused = true;
        return rejection("rate_limited", 429);
      });
      const shown = { permissions: v1Wide, connectionSeq: row.connectionSeq };
      await pr1
        .approveClient(
          pr1Tab.tab,
          client,
          "reauthorize",
          v1Kept,
          shownAt(settings, row.session?.generation ?? 0),
          shown,
        )
        .catch(() => null);
      const [legacy] = pr1Pending.loadPending(settings);
      expect(legacy).toMatchObject({ v: 1, stage: "http" });
      // PR-2 の読み手: 同じ操作を一度だけ送り、確定する（版 1 のキーは消える）。
      const pr2Tab = countingStarts(settings, server);
      await expect(resumeApprovals(pr2Tab.tab)).resolves.toBe(1);
      expect(pr2Tab.starts).toHaveLength(1);
      expect(loadPending(settings)).toEqual([]);
      expect((await rowOf(settings, client)).permissions).toEqual(v1Kept);
      // PR-1 の読み手が、メモリの同じ写しで続けても、もう送らない。
      await pr1.continueApproval(pr1Tab.tab, required(legacy, "the PR-1 copy"));
      expect(pr1Tab.starts).toHaveLength(1);

      // PR-2 の書き手: 仮記録の結果が分からない provisional の写し（版 2）。PR-1 の読み手は触らない。
      const lossy = ambiguousAppend(settings, "approve_session", "down");
      const current = await rowOf(settings, client);
      await saveGrant(lossy.settings, current, {
        methods: ["get_public_key"],
        kinds: [{ from: 1, to: 1 }],
      }).catch(() => null);
      const [provisional] = loadPending(settings);
      expect(provisional).toMatchObject({ v: 2, stage: "provisional" });
      expect(pr1Pending.newerOperations(settings)).toEqual([provisional?.operationId]);
      await expect(pr1.resumeApprovals(pr1Tab.tab)).resolves.toBe(0);
      expect(pr1Tab.starts).toHaveLength(1);
      expect(lossy.landed).toEqual([]);
      // PR-2 の読み手が、あとで同じ写しを確かめて進める。
      lossy.up();
      await expect(resumeApprovals(lossy.settings)).resolves.toBe(1);
      expect(lossy.landed).toHaveLength(1);
      expect((await rowOf(settings, client)).permissions).toEqual({
        methods: ["get_public_key"],
        kinds: [{ from: 1, to: 1 }],
      });
    } finally {
      await server.close();
    }
  },
  90_000,
);

// ───── 差し戻し 1（t229）: ページを閉じた後、別のタブに古い有効な写しがある ─────

/** 開始の要求を一度だけ一時的に断る（サーバには届かない）設定。そのときの保存の写しを、別のタブのメモリとして返す。 */
function refusingOnce(settings: ClientSettings, server: DeviceServer) {
  let memory: PendingApproval[] = [];
  let refused = false;
  const tab = withTransport(settings, server, (input, options) => {
    if (!isStart(input, options) || refused) return Promise.resolve(null);
    refused = true;
    memory = loadPending(settings);
    return Promise.resolve(rejection("rate_limited", 429));
  });
  return { tab, memory: () => memory };
}

test.skipIf(!available)(
  "t229 closed page (API 1): after the page closed and its copy was lost, another tab's old valid http copy may resume X; only the kept range is granted, once",
  async () => {
    const server = await launchDeviceServer(1);
    try {
      const { settings, client, row } = await widened(server, 1);
      const tab1 = refusingOnce(settings, server);
      const failure = narrowedOnly(
        await saveGrant(tab1.tab, row, v1Kept).catch((error: unknown) => error),
      );
      expect(failure.state).not.toBe("stopped");
      const [old] = tab1.memory();
      const mine = required(failure.op, "tab 1's copy");
      expect(old).toMatchObject({ operationId: mine.operationId, stage: "http" });
      // タブ 1 は閉じ、この端末の保存からも写しが消えた。X はログに未解決のまま残る。
      storage.clear();
      expect(await pendingApprovals(settings)).toEqual([mine.operationId]);
      // 別のタブ: メモリの古い有効な写しで照合し直し（保存へ書き戻す）、一覧の更新・同期の再開で進める。
      const { tab: tab2, starts } = countingStarts(settings, server);
      expect(await reapprovalOutcome(tab2, required(old, "tab 2's copy"))).toBe("paused");
      await expect(resumeApprovals(tab2)).resolves.toBe(1);
      expect(starts).toHaveLength(1);
      // R2: X が未解決で、狭める位置・接続が画面に出したときのままなので確定した。付与は残す範囲だけ、一度だけ。
      expect(await grantedAt(settings, client, required(mine.provisionalSeq, "P"))).toBe(true);
      expect((await rowOf(settings, client)).permissions).toEqual(v1Kept);
      expect(await decision(settings, client, sign(7))).toBe("deny");
      await expect(resumeApprovals(tab2)).resolves.toBe(0);
      expect(starts).toHaveLength(1);
      expect(await reapprovalOutcome(settings, mine)).toBe("reapproved");
    } finally {
      await server.close();
    }
  },
  90_000,
);

test.skipIf(!available)(
  "t229 closed page (API 1): when another revoke came after X, the other tab's old copy resumes X but never confirms it; the revoked range stays revoked",
  async () => {
    const server = await launchDeviceServer(1);
    try {
      const { settings, client, row } = await widened(server, 1);
      const tab1 = refusingOnce(settings, server);
      const failure = narrowedOnly(
        await saveGrant(tab1.tab, row, v1Kept).catch((error: unknown) => error),
      );
      const [old] = tab1.memory();
      const mine = required(failure.op, "tab 1's copy");
      storage.clear();
      // ページを閉じたあとで、別の操作が同じアプリを取り消した（X より新しい狭める記録）。
      await restrictClient(
        settings,
        client,
        "revoke",
        (await rowOf(settings, client)).session?.generation ?? 0,
      );
      const { tab: tab2 } = countingStarts(settings, server);
      const said = await reapprovalOutcome(tab2, required(old, "tab 2's copy"));
      expect(said).not.toBe("stopped");
      await resumeApprovals(tab2).catch(() => null);
      // R2a: 確定の前の照合が崩れたので確定せず、取り消した。付与は起きない。R1 を確かめてから止まった。
      expect(await pendingApprovals(settings)).toEqual([]);
      expect(await grantedAt(settings, client, required(mine.provisionalSeq, "P"))).toBe(false);
      expect((await rowOf(settings, client)).permissions).toEqual({ methods: [], kinds: [] });
      expect(await decision(settings, client, sign(3))).not.toBe("allow");
      expect(await reapprovalOutcome(settings, mine)).toBe("stopped");
    } finally {
      await server.close();
    }
  },
  90_000,
);

test.skipIf(!available)(
  "t229 closed page (API 2): the page closed while its provisional record had not reached the server; another tab's old provisional copy writes X once, and only the kept range is granted, once",
  async () => {
    const server = await launchDeviceServer(1, undefined, { RIME_JOB_PROTOCOL: "shared" });
    try {
      const { settings, client, row } = await widened(server, 2);
      // タブ 1: 仮記録の追記の結果が分からず、照合もできない（provisional の写し）。
      const down = ambiguousAppend(settings, "approve_session", "down");
      const failure = narrowedOnly(
        await revokeRange(down.settings, row, range).catch((error: unknown) => error),
      );
      const [old] = loadPending(settings);
      expect(old).toMatchObject({ stage: "provisional", operationId: failure.op?.operationId });
      // タブ 1 は閉じ、保存の写しも消えた。別のタブのメモリに、同じ provisional の写しがある。
      storage.clear();
      down.up();
      const { tab, starts } = countingStarts(down.settings, server);
      await continueApproval(tab, required(old, "tab 2's copy"));
      await continueApproval(tab, required(old, "tab 2's copy"));
      expect(down.landed).toHaveLength(1);
      expect(starts).toHaveLength(1);
      expect(await pendingApprovals(settings)).toEqual([]);
      expect(await decision(settings, client, sign(6))).toBe("allow");
      expect(await decision(settings, client, sign(45_000))).toBe("ask");
    } finally {
      await server.close();
    }
  },
  90_000,
);

// ───── PR-3: 単段の操作（kind の ON）で、保存を書けないときのメモリの写し ─────

test.skipIf(!available)(
  "PR-3 single-step lost copy (API 2): a kind ON refused with a conflict whose cancel and copy cannot be written keeps a memory cancel copy known as unsaved; it stops from that copy and grants nothing",
  async () => {
    const server = await launchDeviceServer(1, undefined, { RIME_JOB_PROTOCOL: "shared" });
    try {
      const { settings, client } = await connected(server, 2);
      const row = await rowOf(settings, client);
      expect(await decision(settings, client, sign(6))).not.toBe("allow");
      const pending = unwritableStorage();
      const broken = ambiguousAppend({ ...settings, pending }, "cancel_session", "down");
      const { tab, starts } = countingStarts(broken.settings, server, () =>
        rejection("conflict", 409),
      );
      const failure = await setSignKind(tab, row, 6, true).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(CancelPending);
      // main: saved は分からない（undefined）まま。画面は「一覧を更新する」で取り消しを続けると言うが、続かない。
      expect(failure).toMatchObject({ saved: false, residue: false, op: { stage: "cancel" } });
      const memory = cancelPending(failure).op;
      expect(starts).toHaveLength(1);
      expect(storage.size).toBe(0);
      expect(await pendingApprovals(settings)).toEqual([memory.operationId]);
      // 保存からの再開は、この操作を知らない（続けられるのは、このページのメモリの写しだけ）。
      await expect(resumeApprovals(broken.settings)).resolves.toBe(0);
      expect(await pendingApprovals(settings)).toEqual([memory.operationId]);
      // 取り消しが届くようになったら、メモリの写しで取り消しを確かめて止まる（R1(a)）。
      broken.up();
      await expect(continueApproval(broken.settings, memory)).rejects.toBeInstanceOf(
        ApprovalStopped,
      );
      expect(await pendingApprovals(settings)).toEqual([]);
      expect(await decision(settings, client, sign(6))).not.toBe("allow");
      expect(starts).toHaveLength(1);
    } finally {
      await server.close();
    }
  },
  90_000,
);

test.skipIf(!available)(
  "PR-3 single-step lost copy (API 2): a kind ON whose start never reaches the server with an unwritable storage is held as a memory copy and continued once; only that kind is granted, once",
  async () => {
    const server = await launchDeviceServer(1, undefined, { RIME_JOB_PROTOCOL: "shared" });
    try {
      const { settings, client } = await connected(server, 2);
      const row = await rowOf(settings, client);
      const pending = unwritableStorage();
      let offline = true;
      const tab = withTransport({ ...settings, pending }, server, (input, options) =>
        offline && isStart(input, options)
          ? Promise.reject(new TypeError("fetch failed"))
          : Promise.resolve(null),
      );
      const failure = await setSignKind(tab, row, 6, true).catch((error: unknown) => error);
      // main: ApiFailure（network）のまま。手元の操作は画面に渡らず、X はログに未解決で残る。
      expect(failure).toBeInstanceOf(SingleUnsettled);
      expect(failure).toMatchObject({ client, saved: false, op: { stage: "http" } });
      const memory = single(failure).op;
      expect(storage.size).toBe(0);
      expect(await pendingApprovals(settings)).toEqual([memory.operationId]);
      offline = false;
      const { tab: again, starts } = countingStarts({ ...settings, pending }, server);
      await continueApproval(again, memory);
      // 同じメモリの写しで二度続けても、開始の要求と付与は一度だけ。
      await continueApproval(again, memory);
      expect(starts).toHaveLength(1);
      expect(await pendingApprovals(settings)).toEqual([]);
      expect(await grantedAt(settings, client, required(memory.provisionalSeq, "P"))).toBe(true);
      expect(await decision(settings, client, sign(6))).toBe("allow");
      expect(await decision(settings, client, sign(7))).not.toBe("allow");
    } finally {
      await server.close();
    }
  },
  90_000,
);
