/* oxlint-disable eslint/max-lines-per-function, eslint/max-lines, eslint/max-classes-per-file, import/max-dependencies -- one fake log and transport for every rule of the common approval flow */
// oxlint-disable vitest/no-conditional-in-test -- the fake transport and log select the step
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import type { ClientSession } from "@rime/api-types";
import { ApiClient } from "../api/index.ts";
import type {
  AppendResult,
  LogDecision,
  PermissionLog,
  PermissionSnapshot,
} from "../sync/index.ts";
import { continueApproval } from "./client-approval.ts";
import { narrowTo, setSignKind, SingleUnsettled, unblockClient } from "./client-permissions.ts";
import {
  loadPending,
  newerOperations,
  pickCopy,
  writeCopy,
  type PendingApproval,
} from "./client-pending.ts";
import { resolvedOutcome } from "./client-reapproval.ts";
import {
  basisFresh,
  mayStart,
  startBasis,
  startDeadline,
  SAFETY_SECONDS,
  START_WINDOW_SECONDS,
} from "./client-start-deadline.ts";
import {
  ApprovalBasisStale,
  ApprovalNewer,
  ApprovalStopped,
  ApprovalUnconfirmed,
  approveClient,
  CancelPending,
  listClients,
  reapprovalOutcome,
  resumeApprovals,
  type ClientSettings,
} from "./clients.ts";
import { required, stubStorage } from "./flow-support.ts";

/*
 * I3b-2t PR-1（設計 5.1.1）の承認の共通の流れの規則を、偽のログと通信で細かく確かめる（実サーバの試験は
 * client-stop-evidence.integration.spec.ts）。
 */

const ACCOUNT = "aa".repeat(32);
const SIGNER = "cc".repeat(32);
const DEVICE = "dd".repeat(32);
const CLIENT = "ab".repeat(32);
const NOW = 1_800_000_000;
const permissions = { methods: ["sign_event" as const], kinds: [{ from: 1, to: 1 }] };

beforeEach(() => {
  stubStorage();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW * 1000);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** 位置・未解決の仮記録・接続の位置だけを投影する、偽の権限ログ。 */
class FakeLog implements PermissionLog {
  seq = 10;
  readonly pending = new Map<string, { originSeq: number; record: LogDecision }>();
  readonly connection = new Map<string, number>();
  readonly written: LogDecision[] = [];
  unavailable = false;
  refuse: LogDecision["kind"] | undefined;
  /** 追記の直前に一度だけ割り込む（別の写しの先着など）。結果を返せば、その結果を返す。 */
  interfere: ((decision: LogDecision) => AppendResult | undefined) | undefined;

  /** 別の写し（別のブラウザ・鍵）が X を取り消した。 */
  cancelElsewhere(operationId: string): number {
    this.seq += 1;
    this.written.push({ kind: "cancel_session", operationId });
    this.pending.delete(operationId);
    return this.seq;
  }

  /** そのあとの、同じアプリの別の接続（接続の位置が進む）。 */
  connectElsewhere(client: string): void {
    this.seq += 1;
    this.connection.set(client, this.seq);
  }

  catchUp() {
    if (this.unavailable)
      return Promise.resolve({ result: "unavailable", reason: "transport" } as const);
    return Promise.resolve({ result: "current", snapshot: this.snapshot() } as const);
  }

  snapshot(): PermissionSnapshot {
    const connection = new Map(this.connection);
    return {
      head: { seq: this.seq, hash: "00".repeat(32) },
      anchor: new Uint8Array(),
      clients: new Map(),
      pending: new Map(this.pending),
      secrets: new Set(),
      connectionSeq: (client) => connection.get(client) ?? 0,
      lastNarrowing: () => 0,
      // oxlint-disable-next-line unicorn/no-useless-undefined -- 偽のログは、処理中の要求を持たない
      currentRequest: () => undefined,
    };
  }

  appendDecision(after: PermissionSnapshot, decision: LogDecision): Promise<AppendResult> {
    const interfere = this.interfere;
    this.interfere = undefined;
    const interfered = interfere?.(decision);
    if (interfered !== undefined) return Promise.resolve(interfered);
    if (decision.kind === this.refuse)
      return Promise.resolve({ result: "unavailable", reason: "transport" });
    if (after.head.seq !== this.seq) return Promise.resolve({ result: "behind", head: this.seq });
    this.seq += 1;
    this.written.push(decision);
    if (decision.kind === "approve_session")
      this.pending.set(decision.operationId, { originSeq: this.seq, record: decision });
    if (decision.kind === "confirm_session" || decision.kind === "cancel_session") {
      const pending = this.pending.get(decision.operationId);
      this.pending.delete(decision.operationId);
      if (decision.kind === "confirm_session" && pending?.record.kind === "approve_session")
        this.connection.set(pending.record.client, pending.originSeq);
    }
    return Promise.resolve({ result: "appended", seq: this.seq });
  }

  issueBunkerSecret() {
    return Promise.resolve({ result: "unavailable", reason: "transport" } as const);
  }

  rotateEpoch() {
    return Promise.resolve({ result: "unavailable", reason: "transport" } as const);
  }
}

const accepted = (generation: number): ClientSession => ({
  client_key: CLIENT,
  signer_key: SIGNER,
  state: "known",
  generation,
  updated_at: NOW,
  updated_by: DEVICE,
});

/** 開始の要求の応答を順に返す通信（Error なら届かない）。送った回数（と署名の時刻）を集める。 */
function fakeApi(replies: (() => Response | Error)[], serverTime = NOW, device = DEVICE) {
  const starts: number[] = [];
  const transport = vi.fn<typeof fetch>((input, options) => {
    const url = new URL(
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
    );
    if (url.pathname === "/v1/server")
      return Promise.resolve(
        Response.json({
          api_version: 1,
          server_time: serverTime,
          server_version: "test",
          vapid_public_key: "",
          relay_url: "wss://rime.example/relay",
          registration: "open",
        }),
      );
    if (url.pathname === "/v1/sessions" && options?.method === "POST") {
      starts.push(Math.floor(Date.now() / 1000));
      const reply = replies.shift()?.() ?? Response.json(accepted(1));
      return reply instanceof Error ? Promise.reject(reply) : Promise.resolve(reply);
    }
    if (url.pathname === "/v1/sessions") return Promise.resolve(Response.json({ sessions: [] }));
    return Promise.reject(new Error(`unexpected ${url.pathname}`));
  });
  const signer = { publicKey: device, signRequest: () => "Rime test" };
  const api = new ApiClient("https://rime.example", 1, signer, transport, "https://rime.example");
  return { api, starts, transport };
}

function settingsWith(log: FakeLog, api: ApiClient, extra: Partial<ClientSettings> = {}) {
  return { api, log, accountId: ACCOUNT, signerKey: SIGNER, ...extra } satisfies ClientSettings;
}

const error = (code: string, status: number) => () =>
  Response.json({ error: { code, message: code } }, { status });

/** ログに X の仮記録を書き、その写しを返す（版 1、P の由来は append）。 */
async function copyOf(
  log: FakeLog,
  overrides: Partial<PendingApproval> = {},
): Promise<PendingApproval> {
  const operationId = overrides.operationId ?? crypto.randomUUID().replaceAll("-", "");
  await log.appendDecision(log.snapshot(), {
    kind: "approve_session",
    client: CLIENT,
    operationId,
    expectedGeneration: 1,
    effect: { kind: "reauthorize", permissions },
  });
  return {
    v: 1,
    operationId,
    accountId: ACCOUNT,
    signerKey: SIGNER,
    deviceKey: DEVICE,
    client: CLIENT,
    expectedGeneration: 1,
    kind: "reauthorize",
    permissions,
    provisionalSeq: log.seq,
    provisionalFrom: "append",
    startBy: NOW + 3600,
    stage: "http",
    ...overrides,
  };
}

function cancelCopyOf(failure: unknown): PendingApproval {
  if (!(failure instanceof CancelPending)) throw new TypeError("expected CancelPending");
  return failure.op;
}

const copyKey = (operationId: string, version = 2) =>
  `rime.settings-approval/${version}/${ACCOUNT}/${operationId}`;

// ───── R3: 期限 ─────

test("R3: the deadline is the earlier of 24 hours and B + the safety bound; ts + 60 = startBy is not sent", () => {
  expect(startDeadline(NOW, NOW - 60)).toBe(NOW + START_WINDOW_SECONDS);
  expect(startDeadline(NOW, NOW - SAFETY_SECONDS + 3600)).toBe(NOW + 3600);
  const startBy = NOW + 1000;
  expect(mayStart(startBy, startBy - 60)).toBe(false);
  expect(mayStart(startBy, startBy - 61)).toBe(true);
  expect(mayStart(undefined, NOW)).toBe(false);
});

test("R3: B is the logged-out row's update time, otherwise the list's signing time minus 60 seconds", () => {
  const row = (state: ClientSession["state"]): ClientSession => ({
    ...accepted(2),
    state,
    updated_at: NOW - 29 * 24 * 60 * 60,
  });
  expect(startBasis(row("logged_out"), NOW)).toBe(NOW - 29 * 24 * 60 * 60);
  expect(startBasis(row("known"), NOW)).toBe(NOW - 60);
  expect(startBasis(row("blocked"), NOW)).toBe(NOW - 60);
  expect(startBasis(undefined, NOW)).toBe(NOW - 60);
  // 29 日前から変わっていない known の行は、B が一覧の時刻なので操作できる。logged_out は境界に近いので書かない。
  expect(basisFresh(NOW, startBasis(row("known"), NOW))).toBe(true);
  expect(basisFresh(NOW, startBasis(row("logged_out"), NOW))).toBe(false);
});

test("R3: the list records B from the same signed response that carried the rows", async () => {
  const log = new FakeLog();
  const { api } = fakeApi([]);
  const rows = await listClients(settingsWith(log, api));
  expect(rows).toEqual([]);
  // 行なし（ログにもない）でも、B の規則は行ごとに同じ。ここでは、一覧の要求の ts を使ったことを、時刻をずらして見る。
  const skewed = fakeApi([]);
  vi.setSystemTime((NOW + 5) * 1000);
  log.connection.set(CLIENT, 3);
  const settings = settingsWith(log, skewed.api);
  const transport = skewed.transport;
  transport.mockImplementation((input) => {
    const url = new URL(
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
    );
    return Promise.resolve(
      url.pathname === "/v1/sessions"
        ? Response.json({
            sessions: [
              { ...accepted(4), state: "logged_out", updated_at: NOW - 100 },
              { ...accepted(2), client_key: "ef".repeat(32) },
            ],
          })
        : Response.json({}),
    );
  });
  const listed = await listClients(settings);
  expect(listed.map((row) => [row.client, row.startBasis])).toEqual([
    [CLIENT, NOW - 100],
    ["ef".repeat(32), NOW + 5 - 60],
  ]);
});

test("R3: a row whose safety bound is too near writes no provisional record, and a two-step narrowing writes no revoke", async () => {
  const log = new FakeLog();
  const { api, starts } = fakeApi([]);
  const settings = settingsWith(log, api);
  const stale = NOW - SAFETY_SECONDS + 60;
  await expect(
    approveClient(settings, CLIENT, "unblock", permissions, { generation: 1, basis: stale }),
  ).rejects.toBeInstanceOf(ApprovalBasisStale);
  await expect(
    narrowTo(
      settings,
      {
        client: CLIENT,
        permissions: { methods: ["sign_event"], kinds: [{ from: 1, to: 10 }] },
        session: accepted(1),
        connectionSeq: 3,
        startBasis: stale,
      },
      permissions,
    ),
  ).rejects.toBeInstanceOf(ApprovalBasisStale);
  expect(log.written).toEqual([]);
  expect(starts).toEqual([]);
});

test("R3: a resend after clock correction is checked again with its own ts and is not sent past the deadline", async () => {
  const log = new FakeLog();
  // サーバの時計は 500 秒進んでいる。最初の送信は時刻のずれで unauthorized、補正したあとの ts は期限を過ぎる。
  const { api, starts } = fakeApi([error("unauthorized", 401)], NOW + 500);
  const settings = settingsWith(log, api);
  const op = await copyOf(log, { startBy: NOW + 200 });
  writeCopy(settings, op);
  const failure = await resumeApprovals(settings).catch((cause: unknown) => cause);
  // 補正した ts + 60 ≥ startBy なので送らずに取り消しへ進み、取り消しをログで確かめた。
  expect(starts).toEqual([NOW]);
  expect(failure).toBeInstanceOf(ApprovalStopped);
  expect(log.written.at(-1)).toEqual({ kind: "cancel_session", operationId: op.operationId });
});

// ───── R4: 拒否の扱い ─────

test("R4: a conflict moves the copy to the cancel stage; a confirmed cancel is the only stop", async () => {
  const log = new FakeLog();
  const { api } = fakeApi([error("conflict", 409)]);
  log.refuse = "cancel_session";
  const settings = settingsWith(log, api);
  const op = await copyOf(log);
  writeCopy(settings, op);
  const failure = await continueApproval(settings, op).catch((cause: unknown) => cause);
  expect(failure).toBeInstanceOf(CancelPending);
  expect(failure).toMatchObject({ reason: "conflict", residue: false });
  expect(loadPending(settings)).toMatchObject([{ stage: "cancel", cancelReason: "conflict" }]);
  expect(await reapprovalOutcome(settings, op, failure)).toBe("cancelling");
  // 続けると、取り消しを書いて確かめる。開始の要求は送り直さない。
  log.refuse = undefined;
  await expect(resumeApprovals(settings)).rejects.toBeInstanceOf(ApprovalStopped);
  expect(loadPending(settings)).toEqual([]);
});

test.each([
  ["rate_limited", 429],
  ["forbidden", 403],
  ["bad_request", 400],
])("R4: %s keeps the http stage for a later resend within the deadline", async (code, status) => {
  const log = new FakeLog();
  const { api, starts } = fakeApi([error(code, status)]);
  const settings = settingsWith(log, api);
  const op = await copyOf(log);
  writeCopy(settings, op);
  await expect(continueApproval(settings, op)).rejects.toMatchObject({ code });
  expect(loadPending(settings)).toMatchObject([{ stage: "http" }]);
  expect(log.pending.has(op.operationId)).toBe(true);
  // 次の再開で送り直して確定する。
  await expect(resumeApprovals(settings)).resolves.toBe(1);
  expect(starts).toHaveLength(2);
  expect(log.connection.get(CLIENT)).toBe(op.provisionalSeq);
});

// ───── R2: 送る・書く前にログで X を確かめる ─────

test("R2: when the log cannot be read, the start is not sent and the copy stays", async () => {
  const log = new FakeLog();
  const { api, starts } = fakeApi([]);
  const settings = settingsWith(log, api);
  const op = await copyOf(log);
  writeCopy(settings, op);
  log.unavailable = true;
  await expect(resumeApprovals(settings)).rejects.toMatchObject({ code: "unavailable" });
  expect(starts).toEqual([]);
  expect(loadPending(settings)).toMatchObject([{ stage: "http" }]);
  await expect(continueApproval(settings, { ...op, stage: "confirm" })).rejects.toMatchObject({
    code: "unavailable",
  });
  expect(log.written.map((record) => record.kind)).toEqual(["approve_session"]);
});

test("R2: a copy made with another device key never sends; it only checks the log and cancels", async () => {
  const log = new FakeLog();
  const { api, starts } = fakeApi([], NOW, "ee".repeat(32));
  const settings = settingsWith(log, api);
  const op = await copyOf(log);
  writeCopy(settings, op);
  await expect(resumeApprovals(settings)).rejects.toBeInstanceOf(ApprovalStopped);
  expect(starts).toEqual([]);
  expect(log.written.at(-1)).toEqual({ kind: "cancel_session", operationId: op.operationId });
});

test("R2: a copy of another signer is not advanced", async () => {
  const log = new FakeLog();
  const { api, starts } = fakeApi([]);
  const settings = settingsWith(log, api);
  const op = await copyOf(log, { signerKey: "99".repeat(32) });
  writeCopy(settings, op);
  await expect(resumeApprovals(settings)).rejects.toMatchObject({ code: "forbidden" });
  expect(starts).toEqual([]);
  expect(log.pending.has(op.operationId)).toBe(true);
  expect(loadPending(settings)).toHaveLength(1);
});

test("R2: in the cancel stage, an operation another tab confirmed is reported as re-approved, not stopped", async () => {
  const log = new FakeLog();
  const { api } = fakeApi([]);
  const settings = settingsWith(log, api);
  const op = await copyOf(log, { stage: "cancel", cancelReason: "conflict" });
  await log.appendDecision(log.snapshot(), {
    kind: "confirm_session",
    operationId: op.operationId,
  });
  await expect(continueApproval(settings, op)).resolves.toBeUndefined();
  expect(log.written.at(-1)?.kind).toBe("confirm_session");
  expect(await reapprovalOutcome(settings, op)).toBe("reapproved");
});

// ───── R1: 止まった根拠 ─────

test("R1(b): a stop needs a P of known origin, a head at or after P, a resolved X and a connection before P", () => {
  const log = new FakeLog();
  const op: PendingApproval = {
    v: 1,
    operationId: "x",
    accountId: ACCOUNT,
    client: CLIENT,
    expectedGeneration: 1,
    kind: "reauthorize",
    permissions,
    provisionalSeq: 10,
    provisionalFrom: "append",
    stage: "cancel",
  };
  log.connection.set(CLIENT, 4);
  expect(resolvedOutcome(log.snapshot(), op)).toBe("not_applied");
  const { provisionalFrom: _, ...unknownOrigin } = op;
  expect(resolvedOutcome(log.snapshot(), unknownOrigin)).toBe("unconfirmed");
  expect(resolvedOutcome(log.snapshot(), { ...op, provisionalSeq: 11 })).toBe("unconfirmed");
  const withoutConnection: PermissionSnapshot = { ...log.snapshot() };
  delete withoutConnection.connectionSeq;
  expect(resolvedOutcome(withoutConnection, op)).toBe("unconfirmed");
  log.connection.set(CLIENT, 10);
  expect(resolvedOutcome(log.snapshot(), op)).toBe("confirmed");
});

test("R1(a): a cancel that the log does not confirm is not a stop", async () => {
  const log = new FakeLog();
  const { api } = fakeApi([]);
  const settings = settingsWith(log, api);
  const op = await copyOf(log, { stage: "cancel", cancelReason: "expired" });
  log.refuse = "cancel_session";
  const failure = await continueApproval(settings, op).catch((cause: unknown) => cause);
  expect(failure).toBeInstanceOf(CancelPending);
  expect(await reapprovalOutcome(settings, op, failure)).toBe("expired");
  expect(await reapprovalOutcome(settings, op)).toBe("expired");
});

// ───── R5: 写しの隔離・版・段階・保存の失敗 ─────

test("R5: new keys never match the old reader's prefix", async () => {
  const log = new FakeLog();
  const { api } = fakeApi([]);
  const settings = settingsWith(log, api);
  const op = await copyOf(log);
  writeCopy(settings, op);
  const keys = Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index));
  expect(keys).toEqual([copyKey(op.operationId)]);
  expect(keys.some((key) => key?.startsWith(`rime.pending-approval:${ACCOUNT}:`) === true)).toBe(
    false,
  );
});

test("R5: a copy of a newer version is not touched, and the same operation's older copy is not advanced", async () => {
  const log = new FakeLog();
  const { api, starts } = fakeApi([]);
  const settings = settingsWith(log, api);
  const op = await copyOf(log);
  writeCopy(settings, op);
  // この読み手（版 2）の知らない版 3 の写し。
  const newer = JSON.stringify({ v: 3, stage: "unknown-stage", operationId: op.operationId });
  localStorage.setItem(copyKey(op.operationId, 3), newer);
  expect(newerOperations(settings)).toEqual([op.operationId]);
  expect(loadPending(settings)).toEqual([]);
  await expect(continueApproval(settings, op)).rejects.toBeInstanceOf(ApprovalNewer);
  expect(await reapprovalOutcome(settings, op)).toBe("newer");
  expect(starts).toEqual([]);
  expect(localStorage.getItem(copyKey(op.operationId, 3))).toBe(newer);
  expect(log.pending.has(op.operationId)).toBe(true);
});

test("R5: stages never go back; a stale http in memory reads the saved cancel under the lock and does not send", async () => {
  const log = new FakeLog();
  const { api, starts } = fakeApi([]);
  const settings = settingsWith(log, api);
  const op = await copyOf(log);
  const cancel = { ...op, stage: "cancel" as const, cancelReason: "conflict" as const };
  expect(writeCopy(settings, cancel)).toBe("saved");
  expect(writeCopy(settings, op)).toBe("kept");
  expect(writeCopy(settings, { ...op, stage: "confirm" })).toBe("kept");
  expect(pickCopy(op, cancel).stage).toBe("cancel");
  expect(pickCopy({ ...op, stage: "confirm" }, cancel).stage).toBe("cancel");
  await expect(continueApproval(settings, op)).rejects.toBeInstanceOf(ApprovalStopped);
  expect(starts).toEqual([]);
});

test("R5: two tabs resuming the same operation are serialized by the lock; only one start is sent", async () => {
  const log = new FakeLog();
  const { api, starts } = fakeApi([error("conflict", 409)]);
  const settings = settingsWith(log, api);
  const op = await copyOf(log);
  writeCopy(settings, op);
  const results = await Promise.allSettled([
    continueApproval(settings, op),
    continueApproval(settings, op),
  ]);
  expect(starts).toHaveLength(1);
  expect(results.map((result) => result.status)).toEqual(["rejected", "rejected"]);
  expect(log.written.filter((record) => record.kind === "cancel_session")).toHaveLength(1);
});

test("R5: when the cancel copy cannot be written it is removed; when neither works the residue is reported", async () => {
  const log = new FakeLog();
  log.refuse = "cancel_session";
  const { api } = fakeApi([error("conflict", 409), error("conflict", 409)]);
  const base = localStorage;
  const failing = (remove: boolean) => ({
    getItem: (key: string) => base.getItem(key),
    key: (index: number) => base.key(index),
    get length() {
      return base.length;
    },
    setItem(key: string, value: string) {
      if (value.includes('"stage":"cancel"')) throw new Error("quota");
      base.setItem(key, value);
    },
    removeItem(key: string) {
      if (!remove) throw new Error("broken");
      base.removeItem(key);
    },
  });
  const removable = settingsWith(log, api, { pending: failing(true) });
  const first = await copyOf(log);
  writeCopy(removable, first);
  const removed = await continueApproval(removable, first).catch((cause: unknown) => cause);
  expect(removed).toMatchObject({ residue: false, op: { stage: "cancel" } });
  expect(loadPending(removable)).toEqual([]);

  const stuck = settingsWith(log, api, { pending: failing(false) });
  const second = await copyOf(log);
  writeCopy(stuck, second);
  const residue = await continueApproval(stuck, second).catch((cause: unknown) => cause);
  expect(residue).toBeInstanceOf(CancelPending);
  expect(residue).toMatchObject({ residue: true, op: { stage: "cancel" } });
  // 保存には古い http が残る。メモリの cancel の写しで取り消しを続けられる。
  expect(loadPending(stuck).map((op) => op.stage)).toEqual(["http"]);
  log.refuse = undefined;
  await expect(continueApproval(stuck, cancelCopyOf(residue))).rejects.toBeInstanceOf(
    ApprovalStopped,
  );
});

// ───── 差し戻し 1（t221）: 先に失敗させる試験 ─────

test("t221-1: a confirm copy made with another device key is not confirmed; it only checks the log and cancels", async () => {
  const log = new FakeLog();
  const { api, starts } = fakeApi([], NOW, "ee".repeat(32));
  const settings = settingsWith(log, api);
  // 前の端末の鍵で開始の要求は受理済み。確定の前に中断し、同じブラウザで端末の鍵が変わった。
  const op = await copyOf(log, { stage: "confirm" });
  writeCopy(settings, op);
  await expect(resumeApprovals(settings)).rejects.toBeInstanceOf(ApprovalStopped);
  expect(starts).toEqual([]);
  expect(log.written.map((record) => record.kind)).toEqual(["approve_session", "cancel_session"]);
  expect(log.connection.get(CLIENT)).toBeUndefined();
});

test("t221-2: an automatic resend after an unknown outcome checks X again; a cancel in between stops further starts", async () => {
  const log = new FakeLog();
  const held: { op?: PendingApproval } = {};
  const { api, starts } = fakeApi([
    () => {
      // 最初の送信の結果は分からない。そのあいだに、別のロックの範囲で X が取り消された。
      log.cancelElsewhere(required(held.op, "op").operationId);
      return new Error("reply lost");
    },
  ]);
  const settings = settingsWith(log, api);
  const op = await copyOf(log);
  held.op = op;
  writeCopy(settings, op);
  const failure = await continueApproval(settings, op).catch((cause: unknown) => cause);
  expect(starts).toHaveLength(1);
  // 再送の前の照合で X の解決を読み、同じスナップショットで判定する（取り消しの位置は P より後、接続は P より前）。
  expect(failure).toBeInstanceOf(ApprovalStopped);
});

test("t221-2: a resend after clock correction checks X again before it is sent", async () => {
  const log = new FakeLog();
  const held: { op?: PendingApproval } = {};
  const { api, starts } = fakeApi([
    () => {
      log.cancelElsewhere(required(held.op, "op").operationId);
      return error("unauthorized", 401)();
    },
  ]);
  const settings = settingsWith(log, api);
  const op = await copyOf(log);
  held.op = op;
  writeCopy(settings, op);
  await expect(continueApproval(settings, op)).rejects.toBeInstanceOf(ApprovalStopped);
  expect(starts).toHaveLength(1);
});

test("t221-3: when the storage cannot even be read, the cancel stage is still returned with its memory copy and the residue", async () => {
  const log = new FakeLog();
  log.refuse = "cancel_session";
  let broken = false;
  // 開始の要求が conflict を受けた時点から、保存の読み書きのすべてが失敗する。
  const { api } = fakeApi([
    () => {
      broken = true;
      return error("conflict", 409)();
    },
  ]);
  const base = localStorage;
  const fail = () => {
    if (broken) throw new Error("storage gone");
  };
  const pending = {
    getItem(key: string) {
      fail();
      return base.getItem(key);
    },
    key(index: number) {
      fail();
      return base.key(index);
    },
    get length() {
      fail();
      return base.length;
    },
    setItem(key: string, value: string) {
      fail();
      base.setItem(key, value);
    },
    removeItem(key: string) {
      fail();
      base.removeItem(key);
    },
  };
  const settings = settingsWith(log, api, { pending });
  const op = await copyOf(log);
  writeCopy(settings, op);
  const failure = await continueApproval(settings, op).catch((cause: unknown) => cause);
  expect(failure).toBeInstanceOf(CancelPending);
  expect(failure).toMatchObject({
    residue: true,
    op: { stage: "cancel", operationId: op.operationId },
  });
  expect(await reapprovalOutcome(settings, op, failure)).toBe("cancelling");
});

test("t221-5: a first tag_taken at H + 1 written by another copy is not this copy's stop; the log decides", async () => {
  const log = new FakeLog();
  const { api } = fakeApi([]);
  const settings = settingsWith(log, api);
  const op = await copyOf(log, { stage: "cancel", cancelReason: "conflict" });
  // 自分の初回の追記の直前に、別の写しが同じ X の取り消しを H + 1 に書き、そのあと同じアプリが別に接続した。
  log.interfere = (decision) => {
    const seq = log.cancelElsewhere(op.operationId);
    log.connectElsewhere(CLIENT);
    return {
      result: "tag_taken",
      seq,
      collision: { kind: "record", record: decision, matchedTags: ["t"] },
    };
  };
  const failure = await continueApproval(settings, op).catch((cause: unknown) => cause);
  // R1(a) は自分の追記の証拠だけ。読み直した (b) は、接続の位置が P より後なので確かめられない。
  expect(failure).not.toBeInstanceOf(ApprovalStopped);
  expect(failure).toBeInstanceOf(ApprovalUnconfirmed);
});

test("t221-5 control: a same-content collision away from H + 1 is judged from the log, too", async () => {
  const log = new FakeLog();
  const { api } = fakeApi([]);
  const settings = settingsWith(log, api);
  const op = await copyOf(log, { stage: "cancel", cancelReason: "conflict" });
  log.interfere = (decision) => {
    log.seq += 1;
    const seq = log.cancelElsewhere(op.operationId);
    return {
      result: "tag_taken",
      seq,
      collision: { kind: "record", record: decision, matchedTags: ["t"] },
    };
  };
  // 読み直した (b): X は解決し、接続の位置は P より前（この操作で付与していない）。
  await expect(continueApproval(settings, op)).rejects.toBeInstanceOf(ApprovalStopped);
});

/** 読み書きのすべてが失敗する保存。 */
function gone(): never {
  throw new Error("storage gone");
}

test("t221-2: while the storage cannot be read, http and confirm copies are not advanced; only a cancel continues", async () => {
  const log = new FakeLog();
  const { api, starts } = fakeApi([]);
  const unreadable = {
    getItem: gone,
    key: gone,
    setItem: gone,
    removeItem: gone,
    get length(): number {
      return gone();
    },
  };
  const settings = settingsWith(log, api, { pending: unreadable });
  const http = await copyOf(log);
  await expect(continueApproval(settings, http)).rejects.toMatchObject({ code: "storage_failed" });
  const confirm = await copyOf(log, { stage: "confirm" });
  await expect(continueApproval(settings, confirm)).rejects.toMatchObject({
    code: "storage_failed",
  });
  expect(starts).toEqual([]);
  expect(log.written.map((record) => record.kind)).toEqual(["approve_session", "approve_session"]);
  const cancel = await copyOf(log, { stage: "cancel", cancelReason: "conflict" });
  await expect(continueApproval(settings, cancel)).rejects.toBeInstanceOf(ApprovalStopped);
  expect(log.written.at(-1)).toEqual({ kind: "cancel_session", operationId: cancel.operationId });
});

// ───── PR-3（I3b-2t）: 単段の操作の写しが保存にあるか、メモリにしかないか ─────

/** 書き込みだけが失敗する保存（`cancel` を含む値だけ失敗させることもできる）。 */
function unwritable(only?: string): NonNullable<ClientSettings["pending"]> {
  const base = localStorage;
  return {
    getItem: (name) => base.getItem(name),
    key: (index) => base.key(index),
    get length() {
      return base.length;
    },
    setItem(name, value) {
      if (only === undefined || value.includes(only)) throw new Error("quota");
      base.setItem(name, value);
    },
    removeItem: (name) => {
      base.removeItem(name);
    },
  };
}

test("PR-3: an unconfirmed cancel says whether its cancel copy is in the storage (saved), is not (unsaved), or cannot be told", async () => {
  // 保存に cancel の写しを書けた: 一覧の更新（保存からの再開）で取り消しを続けられる。
  const log = new FakeLog();
  log.refuse = "cancel_session";
  const { api } = fakeApi([error("conflict", 409), error("conflict", 409)]);
  const settings = settingsWith(log, api);
  const op = await copyOf(log);
  writeCopy(settings, op);
  const saved = await continueApproval(settings, op).catch((cause: unknown) => cause);
  expect(saved).toBeInstanceOf(CancelPending);
  expect(saved).toMatchObject({ residue: false, saved: true, op: { stage: "cancel" } });
  // cancel の写しを書けず、古い写しは消せた: 保存には無い（このページのメモリの写しだけ）。
  const lost = settingsWith(log, api, { pending: unwritable('"stage":"cancel"') });
  const second = await copyOf(log);
  writeCopy(lost, second);
  const unsaved = await continueApproval(lost, second).catch((cause: unknown) => cause);
  expect(unsaved).toMatchObject({ residue: false, saved: false, op: { stage: "cancel" } });
  expect(loadPending(lost).map((copy) => copy.operationId)).not.toContain(second.operationId);
  // 保存を読めない（t221-3 と同じ）: 分からない。
  const unreadable = {
    getItem: gone,
    key: gone,
    setItem: gone,
    removeItem: gone,
    get length(): number {
      return gone();
    },
  };
  const third = await copyOf(log, { stage: "cancel", cancelReason: "conflict" });
  const unknown = await continueApproval(
    settingsWith(log, api, { pending: unreadable }),
    third,
  ).catch((cause: unknown) => cause);
  expect(unknown).toMatchObject({ residue: true, op: { stage: "cancel" } });
  // oxlint-disable-next-line unicorn/no-useless-undefined -- 保存の状況が分からないことを、値 undefined で見る
  expect(unknown).toHaveProperty("saved", undefined);
});

/** 開始の要求が届かない（結果が分からない）。 */
const offline = () => new TypeError("fetch failed");

function unsettled(failure: unknown): InstanceType<typeof SingleUnsettled> {
  if (!(failure instanceof SingleUnsettled)) throw new TypeError("expected SingleUnsettled");
  return failure;
}

test("PR-3: a single-step unblock whose start reply never arrives and whose copy cannot be saved returns the memory copy; continuing it grants once", async () => {
  const log = new FakeLog();
  const { api, starts } = fakeApi([offline, offline, offline]);
  const settings = settingsWith(log, api, { pending: unwritable() });
  const failure = await unblockClient(settings, CLIENT, permissions, {
    generation: 1,
    basis: NOW - 60,
  }).catch((cause: unknown) => cause);
  // main: 手元の操作は画面に渡らず（ApiFailure のまま）、X はログに未解決で残る。
  expect(failure).toBeInstanceOf(SingleUnsettled);
  expect(failure).toMatchObject({ client: CLIENT, saved: false, op: { stage: "http" } });
  const held = unsettled(failure).op;
  expect(loadPending(settings)).toEqual([]);
  expect(log.pending.has(held.operationId)).toBe(true);
  expect(starts).toHaveLength(3);
  // このページのメモリの写しで続ける（保存は書けないまま）。開始の要求と付与は一度だけ。
  await continueApproval(settings, held);
  expect(log.connection.get(CLIENT)).toBe(held.provisionalSeq);
  await continueApproval(settings, held);
  expect(starts).toHaveLength(4);
  expect(log.written.filter((record) => record.kind === "confirm_session")).toHaveLength(1);
});

test("PR-3: a single-step approval keeps its definitive results as they are, and a kind OFF is not an approval", async () => {
  const log = new FakeLog();
  log.refuse = undefined;
  const { api } = fakeApi([error("conflict", 409)]);
  const settings = settingsWith(log, api);
  // conflict のあと、取り消しをログで確かめた: R1(a) の停止のまま（包まない）。
  await expect(
    unblockClient(settings, CLIENT, permissions, { generation: 1, basis: NOW - 60 }),
  ).rejects.toBeInstanceOf(ApprovalStopped);
  // 仮記録を書く前の失敗は、手元の操作が無いので、そのまま。
  await expect(
    unblockClient(settings, CLIENT, permissions, { generation: 1, basis: NOW - 30 * 86_400 }),
  ).rejects.toBeInstanceOf(ApprovalBasisStale);
  const row = {
    client: CLIENT,
    permissions: undefined,
    permissionsV2: { signKinds: [1], crypto: [] },
    session: undefined,
    connectionSeq: 0,
    startBasis: NOW - 60,
  };
  await expect(setSignKind(settings, row, 1, false)).resolves.toBeUndefined();
  expect(log.written.at(-1)).toMatchObject({ kind: "restrict" });
});

test("retains the same pending start while catch-up fails and rechecks its original generation before retry", async () => {
  const log = new FakeLog();
  const operation = await copyOf(log, { v: 2 });
  const { api, starts } = fakeApi([
    () => {
      log.unavailable = true;
      return new TypeError("lost response");
    },
  ]);
  const settings = settingsWith(log, api);
  writeCopy(settings, operation);
  await expect(continueApproval(settings, operation)).rejects.toMatchObject({
    code: "unavailable",
  });
  expect(starts).toHaveLength(1);
  expect(log.written.map(({ kind }) => kind)).toEqual(["approve_session"]);
  expect(loadPending(settings)).toEqual([operation]);

  log.unavailable = false;
  const provisional = log.pending.get(operation.operationId);
  if (provisional?.record.kind !== "approve_session") throw new Error("missing fixture record");
  log.pending.set(operation.operationId, {
    ...provisional,
    record: { ...provisional.record, expectedGeneration: 2 },
  });
  await expect(continueApproval(settings, operation)).rejects.toMatchObject({
    operationId: operation.operationId,
  });
  expect(starts).toHaveLength(1);
  expect(log.written.map(({ kind }) => kind)).toEqual(["approve_session"]);
  expect(loadPending(settings)).toEqual([operation]);

  log.pending.set(operation.operationId, provisional);
  await expect(continueApproval(settings, operation)).resolves.toMatchObject({ state: "known" });
  expect(starts).toHaveLength(2);
  expect(loadPending(settings)).toEqual([]);
});
