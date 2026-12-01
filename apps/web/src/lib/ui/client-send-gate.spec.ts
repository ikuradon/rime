// oxlint-disable import/max-dependencies, eslint/max-lines -- The fixtures exercise the IndexedDB gate and public logout and settings entry points.
import { IDBFactory, IDBObjectStore } from "fake-indexeddb";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import type { LogDecision, PermissionLog, PermissionSnapshot } from "../sync/index.ts";
import { ApiClient } from "../api/index.ts";
import { clientBasis, recheckClient, withClientSection } from "./client-send-gate.ts";
import { indexedDbMarks, readMarks } from "./client-once.ts";
import { logoutClient, resumeLogouts } from "./client-logout.ts";
import { append, ClientDeferred, type ClientSettings } from "./client-settings.ts";
import { fakeLocks } from "./send-gate-test-support.ts";
import type { ClientRow } from "./clients.ts";
import { required } from "./flow-support.ts";

const accountId = "aa".repeat(32);
const client = "bc".repeat(32);
const signerKey = "cd".repeat(32);
const head = { seq: 4, hash: "ef".repeat(32) };
const operationId = "01".repeat(32);
const row: ClientRow = {
  client,
  connected: true,
  blocked: false,
  permissions: undefined,
  session: {
    signer_key: signerKey,
    client_key: client,
    state: "known",
    generation: 8,
    updated_at: 10,
    updated_by: signerKey,
  },
  connectionSeq: 4,
  logoutPending: false,
  startBasis: 0,
};
const logout = {
  client,
  operationId,
  generation: 7,
  updatedAt: 8,
  updatedBy: signerKey,
  connectionSeq: 4,
};
const restrict = { kind: "restrict", client, operationId, effect: { kind: "logout" } } as const;
const provisional = {
  kind: "approve_session",
  client,
  operationId,
  expectedGeneration: 7,
  effect: { kind: "unblock", permissions: { kinds: [], methods: [] } },
} as const satisfies LogDecision;

function documents() {
  let snapshot: PermissionSnapshot = {
    head,
    anchor: new Uint8Array(),
    clients: new Map(),
    pending: new Map([[operationId, { originSeq: 4, record: provisional }]]),
    secrets: new Set(),
    currentRequest: () => {},
  };
  const appendDecision = vi.fn<PermissionLog["appendDecision"]>(() =>
    Promise.resolve({ result: "unavailable", reason: "transport" }),
  );
  const log: PermissionLog = {
    catchUp: () => Promise.resolve({ result: "current", snapshot }),
    appendDecision,
    issueBunkerSecret: () => Promise.resolve({ result: "invalid_secret" }),
    rotateEpoch: () => Promise.resolve({ result: "invalid_request", reason: "snapshot" }),
  };
  const a = {
    accountId,
    signerKey,
    log,
    locks: fakeLocks(),
    api: new ApiClient("https://test.example", 1),
  };
  const b = { ...a };
  const landed = (decision: LogDecision) => {
    snapshot = {
      ...snapshot,
      head: { seq: 5, hash: "ab".repeat(32) },
      successorOf: (parent) =>
        parent.seq === head.seq && parent.hash === head.hash
          ? { kind: "record", seq: 5, record: decision }
          : undefined,
    };
  };
  return { a, b, appendDecision, landed, at: () => snapshot };
}

beforeEach(() => {
  vi.stubGlobal("indexedDB", new IDBFactory());
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function abortPublication() {
  // oxlint-disable-next-line typescript/unbound-method -- Reapply the method to the store below.
  const original = IDBObjectStore.prototype.put;
  return vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
    this: IDBObjectStore,
    value: unknown,
  ) {
    // 応答を失った文書は完了世代を発行できない。事前の印と H だけが残る。
    if (typeof value === "object" && value !== null && "marker" in value && value.marker === null)
      this.transaction.abort();
    return original.call(this, value);
  });
}

test("保存済みの承認を確定して文書が終了しても、別文書の古い一覧は使えない", async () => {
  const { a, b, landed, at } = documents();
  const stale = await clientBasis(accountId);
  const confirm = { kind: "confirm_session", operationId } as const;
  const storage = abortPublication();
  await withClientSection(a, client, (scoped) => scoped.log.appendDecision(at(), confirm));
  landed(confirm);
  const send = vi.fn<() => void>();
  const issue = (settings: ClientSettings) =>
    withClientSection(settings, client, async (_, begin) => {
      await begin(stale);
      send();
    });
  await expect(issue(b)).rejects.toMatchObject({ reason: "pending" });
  await expect(recheckClient(b, client, () => Promise.resolve(row))).resolves.toMatchObject({
    settled: [],
    pending: [{ outcome: "recorded" }],
  });
  await expect(issue(b)).rejects.toMatchObject({ reason: "pending" });
  storage.mockRestore();
  await expect(recheckClient(b, client, () => Promise.resolve(row))).resolves.toMatchObject({
    settled: ["recorded"],
    pending: [],
  });
  await expect(issue(b)).rejects.toMatchObject({ reason: "stale" });
  expect(send).not.toHaveBeenCalled();
});

test("保存済みの切断が初めて追記を送る前に、同じ ID と元の接続を保存する", async () => {
  const { a, b, at } = documents();
  const listed = await clientBasis(accountId);
  await withClientSection(a, client, async (scoped) => {
    scoped.section?.logout(logout);
    await scoped.log.appendDecision(at(), restrict);
  });
  expect(await readMarks(accountId)).toMatchObject([{ operationId, logout, attempts: [head] }]);
  await expect(withClientSection(b, client, (_, begin) => begin(listed))).rejects.toMatchObject({
    reason: "pending",
  });
  await expect(recheckClient(b, client, () => Promise.resolve(row))).resolves.toMatchObject({
    pending: [{ outcome: "unknown" }],
    competition: { head, client },
  });
});

test("旧い印を照合して最初の完了世代を発行する", async () => {
  const { b, landed } = documents();
  const stale = await clientBasis(accountId);
  const decision = { ...restrict, effect: { kind: "revoke" } } as const;
  const legacy = {
    key: `${accountId}:${client}:${operationId}`,
    accountId,
    client,
    operationId,
    decision,
    attempts: [{ ...head }],
  };
  await indexedDbMarks.put(legacy);
  await expect(withClientSection(b, client, (_, begin) => begin(stale))).rejects.toMatchObject({
    reason: "pending",
  });
  landed(decision);
  const result = await recheckClient(b, client, () => Promise.resolve(row));
  expect(result.settled).toEqual(["recorded"]);
  expect(typeof result.state?.generation).toBe("string");
  await expect(withClientSection(b, client, (_, begin) => begin(stale))).rejects.toMatchObject({
    reason: "stale",
  });
  await indexedDbMarks.put({
    ...legacy,
    attempts: [...legacy.attempts, { seq: 5, hash: "ab".repeat(32) }],
  });
  await expect(readMarks(accountId)).resolves.toMatchObject([
    { attempts: [{ seq: 4 }, { seq: 5 }] },
  ]);
});

test("版 3 の切断は接続の世代も含めて追記の後続と比較する", async () => {
  const { a, b, landed, at } = documents();
  const target = {
    kind: "active",
    signerKey,
    sessionGeneration: 7,
    activationId: operationId,
  } as const;
  const decision = { ...restrict, effect: { kind: "logout", target } } as const;
  await withClientSection(a, client, async (scoped) => {
    scoped.section?.logout(logout);
    await scoped.log.appendDecision(at(), decision);
  });
  landed({ ...decision, effect: { kind: "logout", target: { ...target, sessionGeneration: 8 } } });
  await expect(readMarks(accountId)).resolves.toMatchObject([{ decision, logout }]);
  await expect(recheckClient(b, client, () => Promise.resolve(row))).resolves.toMatchObject({
    settled: ["not_recorded"],
  });
});

test("変わった接続への追記を H に固定し、behind 後は載せ替えない", async () => {
  const { a, b, at, appendDecision } = documents();
  await withClientSection(a, client, async (scoped) => {
    scoped.section?.logout(logout);
    await scoped.log.appendDecision(at(), restrict);
  });
  const result = await recheckClient(b, client, () => Promise.resolve(row));
  const competition = required(result.competition, "the selected row has a fixed parent");
  const basis = await clientBasis(accountId);
  appendDecision.mockResolvedValueOnce({ result: "behind", head: 5 });
  const change = { ...restrict, operationId: "02".repeat(32), effect: { kind: "revoke" } } as const;
  const follow = vi.fn<() => void>();
  await expect(
    withClientSection(b, client, async (scoped, begin) => {
      await begin({ ...basis, competition }, () => Promise.resolve(row));
      await append(scoped, change);
      follow();
    }),
  ).rejects.toMatchObject({ code: "conflict" });
  expect(appendDecision).toHaveBeenCalledTimes(2);
  expect(appendDecision).toHaveBeenLastCalledWith(expect.objectContaining({ head }), change);
  expect(follow).not.toHaveBeenCalled();
});

test("H + 1 を先に取った操作だけが、印の確定後に次の接続変更へ進める", async () => {
  const { a, b, at, appendDecision } = documents();
  await withClientSection(a, client, async (scoped) => {
    scoped.section?.logout(logout);
    await scoped.log.appendDecision(at(), restrict);
  });
  const result = await recheckClient(b, client, () => Promise.resolve(row));
  const competition = required(result.competition, "the selected row has a fixed parent");
  const basis = await clientBasis(accountId);
  const displaced = vi.fn<(target: string) => void>();
  const settings = { ...b, onDisplacedLogout: displaced };
  appendDecision.mockResolvedValueOnce({ result: "appended", seq: head.seq + 1 });
  const decision = {
    ...restrict,
    operationId: "02".repeat(32),
    effect: { kind: "block" },
  } as const;
  await withClientSection(settings, client, async (scoped, begin) => {
    await begin({ ...basis, competition }, () => Promise.resolve(row));
    await expect(append(scoped, decision)).resolves.toBe(head.seq + 1);
    await expect(readMarks(accountId)).resolves.toMatchObject([
      { operationId: decision.operationId, attempts: [{ reply: "landed", fixed: true }] },
    ]);
    await scoped.section?.beforeSession(client);
  });
  expect(displaced).toHaveBeenCalledWith(client);
  await expect(readMarks(accountId)).resolves.toEqual([]);
});

test("HTTP 本文が終わらないときも外側の鍵は解け、別文書は事前の印を読む", async () => {
  const { a, b } = documents();
  const basis = await clientBasis(accountId);
  const transport = vi.fn<typeof fetch>(() => Promise.resolve(new Response(new ReadableStream())));
  const api = new ApiClient(
    "https://test.example",
    1,
    { publicKey: signerKey, signRequest: () => "test" },
    transport,
  )
    .withRequestTimeout(10)
    .interruptOnAbort();
  await expect(
    withClientSection({ ...a, api }, client, async (scoped, begin) => {
      await begin(basis);
      await scoped.section?.beforeSession(client);
      await scoped.api.request("POST", "/v1/sessions/end", {});
    }),
  ).rejects.toMatchObject({ name: "TimeoutError" });
  expect(transport).toHaveBeenCalledTimes(1);
  await expect(withClientSection(b, client, (_, begin) => begin(basis))).rejects.toMatchObject({
    reason: "pending",
  });
});

function savedLogouts() {
  const values = new Map<string, string>();
  return {
    get length() {
      return values.size;
    },
    getItem: (key: string) => values.get(key) ?? null,
    setItem(key: string, value: string) {
      values.set(key, value);
    },
    removeItem(key: string) {
      values.delete(key);
    },
    key: (index: number) => [...values.keys()][index] ?? null,
  };
}

test("切断は最初に列挙した ID だけを再開し、手動再試行で別の ID に替えない", async () => {
  const { a, appendDecision } = documents();
  const pending = savedLogouts();
  const prefix = `rime.pending-logout:${accountId}:${signerKey}:`;
  const other = { ...logout, client: "10".repeat(32), operationId: "11".repeat(32) };
  pending.setItem(prefix + operationId, JSON.stringify(logout));
  const seen: string[] = [];
  const api = new ApiClient(
    "https://test.example",
    1,
    { publicKey: signerKey, signRequest: () => "test" },
    () => Promise.resolve(Response.json({ sessions: [] })),
  );
  const settings: ClientSettings = {
    ...a,
    pending,
    api,
    locks: navigator.locks,
    resume: (target, work) => {
      seen.push(target);
      pending.removeItem(prefix + operationId);
      pending.setItem(prefix + other.operationId, JSON.stringify(other));
      return withClientSection({ ...a, pending, api, locks: navigator.locks }, target, work);
    },
  };
  await expect(resumeLogouts(settings)).resolves.toEqual([{ client, status: "skipped" }]);
  expect(seen).toEqual([client]);
  const fresh = vi.fn<() => Promise<void>>();
  await expect(
    withClientSection(settings, client, (scoped) =>
      logoutClient(scoped, { ...row, logoutPending: true, logoutOperation: operationId }, fresh),
    ),
  ).rejects.toBeInstanceOf(ClientDeferred);
  expect(fresh).not.toHaveBeenCalled();
  expect(appendDecision).not.toHaveBeenCalled();
});
