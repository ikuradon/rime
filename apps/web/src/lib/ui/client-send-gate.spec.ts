// oxlint-disable import/max-dependencies, eslint/max-lines -- The fixtures exercise the IndexedDB gate and public logout and settings entry points.
import { IDBFactory, IDBObjectStore } from "fake-indexeddb";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import type { LogDecision, PermissionLog, PermissionSnapshot } from "../sync/index.ts";
import { ApiClient } from "../api/index.ts";
import {
  clientBasis,
  recheckClient,
  withClientResumes,
  withClientSection,
  type ClientBasis,
} from "./client-send-gate.ts";
import { indexedDbMarks, MarkUnwritable, readMarks } from "./client-once.ts";
import { loadLogouts, logoutClient, resumeLogouts } from "./client-logout.ts";
import { resumeApprovals, cancelMarkedApproval } from "./client-approval.ts";
import { writeCopy } from "./client-pending.ts";
import { ApprovalStopped } from "./client-reapproval.ts";
import { append, ClientDeferred, resumeClient, type ClientSettings } from "./client-settings.ts";
import { fakeLocks, memoryStorage } from "./send-gate-test-support.ts";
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

function failWrites(matches: (value: object) => boolean) {
  // oxlint-disable-next-line typescript/unbound-method -- Reapply the method to the store below.
  const original = IDBObjectStore.prototype.put;
  return vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
    this: IDBObjectStore,
    value: unknown,
  ) {
    if (typeof value === "object" && value !== null && matches(value)) this.transaction.abort();
    return original.call(this, value);
  });
}

function publicationWrite(value: object): boolean {
  return "marker" in value && value.marker === null;
}

test("保存済みの承認を確定して文書が終了しても、別文書の古い一覧は使えない", async () => {
  const { a, b, landed, at } = documents();
  const stale = await clientBasis(accountId);
  const confirm = { kind: "confirm_session", operationId } as const;
  const storage = failWrites(publicationWrite);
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

test("M5: 正常に完了した別文書の後では、古い一覧から送らない", async () => {
  const { a, b, appendDecision } = documents();
  const listed = await clientBasis(accountId);
  appendDecision.mockResolvedValueOnce({ result: "appended", seq: head.seq + 1 });
  await withClientSection(a, client, async (scoped, begin) => {
    await begin(listed);
    await append(scoped, restrict);
  });
  expect(await readMarks(accountId)).toEqual([]);

  const send = vi.fn<() => void>();
  await expect(
    withClientSection(b, client, async (_, begin) => {
      await begin(listed);
      send();
    }),
  ).rejects.toMatchObject({ reason: "stale" });
  expect(send).not.toHaveBeenCalled();
});

test("M6: 一覧取得の間に別文書が保存した試みを、古い照合で片付けない", async () => {
  const { a, b, at, landed } = documents();
  const first = { ...restrict, effect: { kind: "revoke" } } as const;
  await withClientSection(a, client, (scoped) => scoped.log.appendDecision(at(), first));
  landed(first);
  const reading = Promise.withResolvers<void>();
  const release = Promise.withResolvers<ClientRow>();
  const checking = recheckClient(b, client, () => {
    reading.resolve();
    return release.promise;
  });
  await reading.promise;

  const newer = { ...first, operationId: "02".repeat(32) };
  let active = true;
  try {
    await withClientSection({ ...a, active: () => active }, client, async (scoped) => {
      await scoped.log.appendDecision(at(), newer);
      active = false;
    });
  } finally {
    release.resolve(row);
  }
  await expect(checking).rejects.toBeInstanceOf(ClientDeferred);
  const basis = await clientBasis(accountId);
  expect(basis.targets.get(client)?.marker).toMatchObject({ state: "sending" });
  expect(await readMarks(accountId)).toMatchObject([{ decision: first }, { decision: newer }]);
});

test("M10: 保存した承認を HTTP から再開するとき、送信前に区間印がある", async () => {
  const { a, appendDecision } = documents();
  const pending = savedCopies();
  const observed = vi.fn<(marker: unknown) => void>();
  const transport = vi.fn<typeof fetch>(async () => {
    const basis = await clientBasis(accountId);
    observed(basis.targets.get(client)?.marker);
    return Response.json({ error: { code: "forbidden" } }, { status: 403 });
  });
  const api = new ApiClient(
    "https://test.example",
    1,
    { publicKey: signerKey, signRequest: () => "test" },
    transport,
  );
  const settings = withClientResumes({ ...a, api, pending, locks: navigator.locks });
  expect(
    writeCopy(settings, {
      v: 2,
      accountId,
      signerKey,
      deviceKey: signerKey,
      client,
      operationId,
      expectedGeneration: 7,
      kind: "unblock",
      permissions: provisional.effect.permissions,
      provisionalSeq: head.seq,
      provisionalFrom: "log",
      stage: "http",
      startBy: api.now() + 120,
    }),
  ).toBe("saved");
  await expect(resumeApprovals(settings)).rejects.toMatchObject({ code: "forbidden" });
  expect(transport).toHaveBeenCalledTimes(1);
  expect(transport).toHaveBeenCalledWith(
    "https://test.example/v1/sessions",
    expect.objectContaining({ method: "POST" }),
  );
  expect(observed).toHaveBeenCalledWith(expect.objectContaining({ state: "sending" }));
  expect(appendDecision).not.toHaveBeenCalled();
});

test("保存できない間は保存済みの操作を送らず、回復後に同じ ID で進む", async () => {
  const { a, at, appendDecision } = documents();
  const send = () =>
    withClientSection(a, client, (scoped) => scoped.log.appendDecision(at(), restrict));
  const storage = failWrites(() => true);
  await expect(send()).rejects.toBeInstanceOf(MarkUnwritable);
  expect(appendDecision).not.toHaveBeenCalled();
  expect(await readMarks(accountId)).toEqual([]);

  storage.mockRestore();
  appendDecision.mockResolvedValueOnce({ result: "appended", seq: head.seq + 1 });
  await expect(send()).resolves.toMatchObject({ result: "appended" });
  expect(appendDecision).toHaveBeenCalledOnce();
  expect(appendDecision).toHaveBeenCalledWith(expect.objectContaining({ head }), restrict);
});

function lastAttempt(value: object): object | undefined {
  if (!("attempts" in value) || !Array.isArray(value.attempts)) return undefined;
  const last: unknown = value.attempts.at(-1);
  return typeof last === "object" && last !== null ? last : undefined;
}

function replyWrite(value: object): boolean {
  const last = lastAttempt(value);
  return last !== undefined && "reply" in last;
}

function attemptAt(seq: number): (value: object) => boolean {
  return (value) => {
    const last = lastAttempt(value);
    return last !== undefined && "seq" in last && last.seq === seq;
  };
}

test("応答だけを保存できなくても、事前の H を残してログで確定を照合する", async () => {
  const { a, b, landed, at, appendDecision } = documents();
  failWrites(replyWrite);
  appendDecision.mockResolvedValueOnce({ result: "appended", seq: head.seq + 1 });
  await withClientSection(a, client, (scoped) => scoped.log.appendDecision(at(), restrict));
  const [mark] = await readMarks(accountId);
  expect(mark?.attempts).toEqual([expect.objectContaining(head)]);
  expect(mark?.attempts[0]).not.toHaveProperty("reply");

  landed(restrict);
  await expect(recheckClient(b, client, () => Promise.resolve(row))).resolves.toMatchObject({
    settled: ["recorded"],
    pending: [],
  });
  expect(await readMarks(accountId)).toEqual([]);
});

test("二度目の H を保存できないときは、最初の送信だけで止まる", async () => {
  const { a, landed, appendDecision } = documents();
  const next = head.seq + 1;
  appendDecision.mockImplementationOnce(() => {
    landed({ ...restrict, operationId: "03".repeat(32) });
    return Promise.resolve({ result: "behind", head: next });
  });
  failWrites(attemptAt(next));
  await expect(
    withClientSection(a, client, (scoped) => append(scoped, restrict)),
  ).rejects.toBeInstanceOf(MarkUnwritable);
  expect(appendDecision).toHaveBeenCalledOnce();
  expect(appendDecision).toHaveBeenCalledWith(expect.objectContaining({ head }), restrict);
});

test.each([
  { first: "saved", second: "fresh" },
  { first: "fresh", second: "saved" },
] as const)(
  "外側の門で $first が先に進む間は、同じ対象の $second を保留する",
  async ({ first, second }) => {
    const { a, b } = documents();
    const listed = await clientBasis(accountId);
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const pause = () => {
      started.resolve();
      return release.promise;
    };
    const saved = (work: () => Promise<void>) => resumeClient(withClientResumes(a), client, work);
    const fresh = (work: () => Promise<void>) =>
      withClientSection(b, client, async (_, begin) => {
        await begin(listed);
        await work();
      });
    const entrances = { saved, fresh };
    const running = entrances[first](pause);
    await started.promise;
    const send = vi.fn<() => Promise<void>>();
    try {
      await expect(entrances[second](send)).rejects.toBeInstanceOf(ClientDeferred);
      expect(send).not.toHaveBeenCalled();
    } finally {
      release.resolve();
      await running;
    }
  },
);

test("保留中の試みがあっても、別の対象と別アカウントは操作できる", async () => {
  const { a, b, at } = documents();
  await withClientSection(a, client, (scoped) => scoped.log.appendDecision(at(), restrict));
  const listed = await clientBasis(accountId);
  await expect(withClientSection(b, client, (_, begin) => begin(listed))).rejects.toMatchObject({
    reason: "pending",
  });
  await withClientSection(b, "bd".repeat(32), (_, begin) => begin(listed));
  const other = { ...b, accountId: "bb".repeat(32) };
  const otherList = await clientBasis(other.accountId);
  await withClientSection(other, client, (_, begin) => begin(otherList));
});

test("R5 の写しだけを読めないときは、検証済みの同じ X の取り消しを送る", async () => {
  const { a, appendDecision } = documents();
  const pending = memoryStorage();
  pending.fail("get", true);
  const settings = withClientResumes({ ...a, pending, locks: navigator.locks });
  appendDecision.mockResolvedValueOnce({ result: "appended", seq: head.seq + 1 });
  await expect(
    cancelMarkedApproval(settings, client, head, { originSeq: head.seq, record: provisional }),
  ).rejects.toBeInstanceOf(ApprovalStopped);
  expect(appendDecision).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ head }), {
    kind: "cancel_session",
    operationId,
  });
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

function savedCopies() {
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
  const pending = savedCopies();
  const prefix = `rime.pending-logout:${accountId}:${signerKey}:`;
  const other = { ...logout, client: "10".repeat(32), operationId: "11".repeat(32) };
  const replacement = { ...other, client };
  pending.setItem(prefix + operationId, JSON.stringify(logout));
  const seen: string[] = [];
  const transport = vi.fn<typeof fetch>(() => Promise.resolve(Response.json({ sessions: [] })));
  const api = new ApiClient(
    "https://test.example",
    1,
    { publicKey: signerKey, signRequest: () => "test" },
    transport,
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
  transport.mockClear();
  pending.removeItem(prefix + other.operationId);
  pending.setItem(prefix + replacement.operationId, JSON.stringify(replacement));
  const fresh = vi.fn<() => Promise<void>>();
  await expect(
    withClientSection(settings, client, (scoped) =>
      logoutClient(scoped, { ...row, logoutPending: true, logoutOperation: operationId }, fresh),
    ),
  ).rejects.toMatchObject({ reason: "stale" });
  expect(fresh).not.toHaveBeenCalled();
  expect(appendDecision).not.toHaveBeenCalled();
  expect(transport).not.toHaveBeenCalled();
});

function fixedLogoutDocuments() {
  const setup = documents();
  const { b, at } = setup;
  const pending = savedCopies();
  let session = required(row.session, "current client's session");
  const ends = vi.fn<(body: unknown) => void>();
  const transport = vi.fn<typeof fetch>((url, init) => {
    if (typeof url !== "string" || !url.endsWith("/v1/sessions/end"))
      return Promise.resolve(Response.json({ sessions: [session] }));
    const body = init?.body;
    if (!(body instanceof Uint8Array)) throw new TypeError("signed request body required");
    ends(JSON.parse(new TextDecoder().decode(body)));
    session = { ...session, state: "logged_out", generation: session.generation + 1 };
    return Promise.resolve(new Response(null, { status: 204 }));
  });
  const api = new ApiClient(
    "https://test.example",
    1,
    { publicKey: signerKey, signRequest: () => "test" },
    transport,
  );
  let observedHead: typeof head | undefined;
  const log: PermissionLog = {
    ...b.log,
    catchUp: () =>
      Promise.resolve({
        result: "current",
        snapshot: {
          ...at(),
          head: observedHead ?? at().head,
          connectionSeq: () => row.connectionSeq,
        },
      }),
  };
  const current = withClientResumes({ ...b, api, log, pending, locks: navigator.locks });
  const observeHead = (value?: typeof head) => {
    observedHead = value;
  };
  return { ...setup, current, ends, observeHead };
}

// oxlint-disable-next-line eslint/max-lines-per-function -- All observations follow the same saved ID through interruption, choice, and confirmation.
test("G1: 同じ H で切断を選び直すまで待ち、同じ ID と今の接続だけを使う", async () => {
  const { a, current, at, appendDecision, ends, landed, observeHead } = fixedLogoutDocuments();
  await withClientSection(a, client, async (scoped) => {
    scoped.section?.logout(logout);
    await scoped.log.appendDecision(at(), restrict);
  });
  const before = await recheckClient(current, client, () => Promise.resolve(row));
  const basis = {
    ...(await clientBasis(accountId)),
    competition: required(before.competition, "old logout competes with this row"),
  };
  await expect(
    withClientSection(current, client, (scoped, begin) =>
      logoutClient(scoped, row, () => begin(basis, () => Promise.resolve(row))),
    ),
  ).rejects.toMatchObject({ code: "unavailable" });
  expect(appendDecision).toHaveBeenCalledTimes(2);
  const saved = required(loadLogouts(current)[0], "the fixed logout was saved");
  const retryId = saved.operationId;
  expect(retryId).not.toBe(operationId);
  expect(appendDecision.mock.calls[1]?.[1]).toMatchObject({ operationId: retryId });
  const retryRow = { ...row, logoutPending: true, logoutOperation: retryId };
  await expect(resumeLogouts(current)).resolves.toEqual([{ client, status: "deferred" }]);
  expect(appendDecision).toHaveBeenCalledTimes(2);
  expect(ends).not.toHaveBeenCalled();
  const checked = await recheckClient(current, client, () => Promise.resolve(retryRow));
  expect(checked.competition).toBeDefined();
  expect(checked.pending.map(({ mark }) => mark.operationId)).toContain(retryId);
  const retryBasis = {
    ...(await clientBasis(accountId)),
    competition: required(checked.competition, "the fixed attempt still competes at H"),
  };
  const retry = (latest = retryRow) =>
    withClientSection(current, client, (scoped, begin) =>
      logoutClient(scoped, retryRow, (op) => begin(retryBasis, () => Promise.resolve(latest), op)),
    );
  await expect(retry({ ...retryRow, logoutOperation: operationId })).rejects.toMatchObject({
    reason: "stale",
  });
  await expect(retry({ ...retryRow, connectionSeq: row.connectionSeq + 1 })).rejects.toMatchObject({
    reason: "stale",
  });
  expect(appendDecision).toHaveBeenCalledTimes(2);
  await expect(retry()).rejects.toMatchObject({ code: "unavailable" });
  expect(appendDecision).toHaveBeenCalledTimes(3);
  expect(appendDecision.mock.calls[2]?.[0].head).toEqual(head);
  expect(appendDecision.mock.calls[2]?.[1]).toMatchObject({ operationId: retryId });
  expect(ends).not.toHaveBeenCalled();

  observeHead({ seq: head.seq + 1, hash: "b3".repeat(32) });
  await expect(retry()).rejects.toBeInstanceOf(ClientDeferred);
  expect(appendDecision).toHaveBeenCalledTimes(3);
  expect(ends).not.toHaveBeenCalled();
  observeHead();

  landed({ ...restrict, operationId: retryId });
  await recheckClient(current, client, () => Promise.resolve(retryRow));
  await expect(resumeLogouts(current)).resolves.toEqual([{ client, status: "completed" }]);
  expect(appendDecision).toHaveBeenCalledTimes(3);
  expect(ends).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ op_id: retryId, expected_generation: 8 }),
  );
});

test("G2: HTTP だけの区間で世代の保存に失敗したら、再照合に必要な印と結果を返す", async () => {
  const { a, b } = documents();
  await withClientSection(a, client, async (scoped) => {
    await scoped.section?.beforeSession(client);
    throw new Error("simulated unknown HTTP reply");
  }).catch(() => {});
  expect(await readMarks(accountId)).toEqual([]);
  expect((await clientBasis(accountId)).targets.get(client)?.marker).not.toBeNull();
  const storage = failWrites(publicationWrite);
  const result = await recheckClient(b, client, () => Promise.resolve(row));
  expect((await clientBasis(accountId)).targets.get(client)?.marker).not.toBeNull();
  expect(result).toMatchObject({ settled: [], pending: [], publicationFailed: true });
  storage.mockRestore();
  const recovered = await recheckClient(b, client, () => Promise.resolve(row));
  expect(recovered).not.toHaveProperty("publicationFailed");
  expect((await clientBasis(accountId)).targets.get(client)?.marker).toBeNull();
});

test("L131 F6: 「確かめる」の中で読んだ一覧は、二つ目の鍵で確かめた世代に結び付き、更新せずに選び直せる", async () => {
  const { a, b, at, landed } = documents();
  const first = { ...restrict, effect: { kind: "revoke" } } as const;
  await withClientSection(a, client, (scoped) => scoped.log.appendDecision(at(), first));
  landed(first);
  // 「確かめる」の前に読んだ一覧（印がある）は、片付けの後も使えない。
  const before = await clientBasis(accountId);
  const result = await recheckClient(b, client, () => Promise.resolve(row));
  expect(result).toMatchObject({ settled: ["recorded"], pending: [] });
  const send = vi.fn<() => void>();
  const issue = (settings: ClientSettings, basis: ClientBasis | undefined) =>
    withClientSection(settings, client, async (_, begin) => {
      await begin(basis);
      send();
    });
  await expect(issue(b, before)).rejects.toMatchObject({ reason: "stale" });
  expect(send).not.toHaveBeenCalled();
  // 照合の中で読んだ行は、片付けた世代に結び付く（docs/send-once.md §1.2 の 3・§3）。
  const checked = required(result.basis, "the rows read inside the check are bound");
  expect(checked.targets.get(client)).toEqual(result.state);
  await issue(b, checked);
  expect(send).toHaveBeenCalledOnce();
  // その操作が世代を進めたので、同じ一覧からの二度目は送らない。
  await expect(issue(a, checked)).rejects.toMatchObject({ reason: "stale" });
  expect(send).toHaveBeenCalledOnce();
});

test("L131 F6: まだ着き得る試みがあれば、結び付けた一覧でも送らない。世代を保存できなかった「確かめる」は一覧を結び付けない", async () => {
  const { a, b, at, landed } = documents();
  const first = { ...restrict, effect: { kind: "revoke" } } as const;
  await withClientSection(a, client, (scoped) => scoped.log.appendDecision(at(), first));
  const open = await recheckClient(b, client, () => Promise.resolve(row));
  expect(open.pending).toHaveLength(1);
  await expect(withClientSection(b, client, (_, begin) => begin(open.basis))).rejects.toMatchObject(
    { reason: "pending" },
  );
  landed(first);
  const storage = failWrites(publicationWrite);
  const failed = await recheckClient(b, client, () => Promise.resolve(row));
  expect(failed).toMatchObject({ publicationFailed: true });
  expect(failed.basis).toBeUndefined();
  storage.mockRestore();
});

test("L134 N3: 再読み込みの後、「確かめる」の前に固定 H の切断を選び直すと、一覧の更新でなく照合を求める", async () => {
  const { a, current, at, appendDecision, ends } = fixedLogoutDocuments();
  await withClientSection(a, client, async (scoped) => {
    scoped.section?.logout(logout);
    await scoped.log.appendDecision(at(), restrict);
  });
  const checked = await recheckClient(current, client, () => Promise.resolve(row));
  const basis = {
    ...(await clientBasis(accountId)),
    competition: required(checked.competition, "old logout competes with this row"),
  };
  await expect(
    withClientSection(current, client, (scoped, begin) =>
      logoutClient(scoped, row, () => begin(basis, () => Promise.resolve(row))),
    ),
  ).rejects.toMatchObject({ code: "unavailable" });
  const saved = required(loadLogouts(current)[0], "the fixed logout was saved");
  const retryRow = { ...row, logoutPending: true, logoutOperation: saved.operationId };
  // 再読み込み: 競合の根拠は「確かめる」でしか作られない。
  const reloaded = await clientBasis(accountId);
  expect(reloaded.competition).toBeUndefined();
  await expect(
    withClientSection(current, client, (scoped, begin) =>
      logoutClient(scoped, retryRow, (op) => begin(reloaded, () => Promise.resolve(retryRow), op)),
    ),
  ).rejects.toMatchObject({ reason: "pending" });
  expect(appendDecision).toHaveBeenCalledTimes(2);
  expect(ends).not.toHaveBeenCalled();
});

test("L134 N1: 固定 H の追記が同じ記録の tag_taken で返っても、H + 1 を確かめるまで終了の POST を送らない", async () => {
  const { a, current, at, appendDecision, ends } = fixedLogoutDocuments();
  await withClientSection(a, client, async (scoped) => {
    scoped.section?.logout(logout);
    await scoped.log.appendDecision(at(), restrict);
  });
  const checked = await recheckClient(current, client, () => Promise.resolve(row));
  const basis = {
    ...(await clientBasis(accountId)),
    competition: required(checked.competition, "old logout competes with this row"),
  };
  appendDecision.mockImplementationOnce((_, decision) =>
    Promise.resolve({
      result: "tag_taken",
      seq: head.seq + 1,
      collision: { kind: "record", record: decision, matchedTags: [] },
    }),
  );
  await expect(
    withClientSection(current, client, (scoped, begin) =>
      logoutClient(scoped, row, () => begin(basis, () => Promise.resolve(row))),
    ),
  ).rejects.toBeInstanceOf(ClientDeferred);
  expect(appendDecision).toHaveBeenCalledTimes(2);
  expect(appendDecision.mock.calls[1]?.[0].head).toEqual(head);
  // 応答は同じ記録を示すが、H + 1 の確認と世代の発行（`appended` の枝）を経ていない。
  await expect(readMarks(accountId)).resolves.toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        attempts: [expect.objectContaining({ fixed: true, reply: "landed" })],
      }),
    ]),
  );
  expect(ends).not.toHaveBeenCalled();
  expect(loadLogouts(current)).toHaveLength(1);
});
