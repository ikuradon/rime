/* oxlint-disable eslint/max-lines-per-function, eslint/max-lines, import/max-dependencies, eslint/no-await-in-loop -- one fake log and transport for every stage of the repair binding; the shapes of one stage run in order */
// oxlint-disable vitest/no-conditional-in-test -- the fake transport and log select the step
// F9 R-b 追補 5（docs/i6-log-repair.md の「権限と一回性」）: 設定の写しを、この端末が確かめた最新の復旧の ID
// （越えた公開済みの復旧の H+1）に束縛する。旧い ID・ID の無い写し（復旧の後）は、どの段階でも HTTP も追記も
// 進めずに片付ける。復旧の無いアカウントは今のまま（ID の無い写しが進む）。
// 偽のログ（スナップショットの `repair`）と通信で、段階ごと・照合の時点ごとに確かめる。実サーバの F9 の事故は
// account/repair-copy-bound.integration.spec.ts。
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import type { ClientSession, SyncHead } from "@rime/api-types";
import { ApiClient } from "../api/index.ts";
import type {
  AppendResult,
  LogDecision,
  PermissionLog,
  PermissionSnapshot,
} from "../sync/index.ts";
import { cancelMarkedApproval, continueApproval } from "./client-approval.ts";
import { approvalFailureText, REPAIRED, REPAIRED_KEPT } from "./client-approval-text.ts";
import { loadPending, readCopy, writeCopy, type PendingApproval } from "./client-pending.ts";
import { ApprovalRepaired, ApprovalStopped, boundToRepair } from "./client-reapproval.ts";
import {
  approveClient,
  reapprovalOutcome,
  resumeApprovals,
  type ClientSettings,
} from "./clients.ts";
import { clientBasis, withClientResumes } from "./client-send-gate.ts";
import { stubStorage } from "./flow-support.ts";
import { memoryStorage } from "./send-gate-test-support.ts";

const ACCOUNT = "aa".repeat(32);
const SIGNER = "cc".repeat(32);
const DEVICE = "dd".repeat(32);
const CLIENT = "ab".repeat(32);
const NOW = 1_800_000_000;
const permissions = { methods: ["sign_event" as const], kinds: [{ from: 7, to: 7 }] };
/** 前の復旧と、この端末が確かめた最新の復旧（越えた H+1）。 */
const OLD: SyncHead = { seq: 4, hash: "41".repeat(32) };
const LATEST: SyncHead = { seq: 9, hash: "42".repeat(32) };

beforeEach(() => {
  stubStorage();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW * 1000);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** 位置・未解決の仮記録・接続の位置と、越えた最新の復旧（`repair`）だけを投影する、偽の権限ログ。 */
class FakeLog implements PermissionLog {
  seq = 10;
  repair: SyncHead | undefined;
  readonly pending = new Map<string, { originSeq: number; record: LogDecision }>();
  readonly connection = new Map<string, number>();
  readonly written: LogDecision[] = [];
  /** 読み取りの直前に一度だけ割り込む（読み取りの間に復旧を越えた、など）。 */
  beforeRead: (() => void) | undefined;
  /** 追記が着いたあと一度だけ割り込む。 */
  afterAppend: ((decision: LogDecision) => void) | undefined;

  constructor(repair?: SyncHead) {
    this.repair = repair;
  }

  /**
   * 公開済みの復旧（H+1）を越えた: 未解決の仮記録・接続を閉じ（docs/i6-log-repair.md の「権限と一回性」）、
   * H+1 を最新の復旧の ID にする。
   */
  crossRepair(): SyncHead {
    this.seq += 1;
    this.pending.clear();
    this.connection.clear();
    this.repair = { seq: this.seq, hash: `${this.seq}`.padStart(2, "0").repeat(32).slice(0, 64) };
    return this.repair;
  }

  catchUp() {
    const hook = this.beforeRead;
    this.beforeRead = undefined;
    hook?.();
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
      ...(this.repair === undefined ? {} : { repair: { ...this.repair } }),
      connectionSeq: (client) => connection.get(client) ?? 0,
      lastNarrowing: () => 0,
      // oxlint-disable-next-line unicorn/no-useless-undefined -- 偽のログは、処理中の要求を持たない
      currentRequest: () => undefined,
    };
  }

  appendDecision(after: PermissionSnapshot, decision: LogDecision): Promise<AppendResult> {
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
    const seq = this.seq;
    const hook = this.afterAppend;
    this.afterAppend = undefined;
    hook?.(decision);
    return Promise.resolve({ result: "appended", seq });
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

/** 開始の要求を数える通信（`drop` なら届かない）。 */
function fakeApi(options: { drop?: () => boolean; onStart?: () => void } = {}) {
  const starts: number[] = [];
  const transport = vi.fn<typeof fetch>((input, init) => {
    const url = new URL(
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
    );
    if (url.pathname === "/v1/server")
      return Promise.resolve(
        Response.json({
          api_version: 1,
          server_time: NOW,
          server_version: "test",
          vapid_public_key: "",
          relay_url: "wss://rime.example/relay",
          registration: "open",
        }),
      );
    if (url.pathname === "/v1/sessions" && init?.method === "POST") {
      if (options.drop?.() === true) return Promise.reject(new Error("dropped start"));
      starts.push(Date.now());
      options.onStart?.();
      return Promise.resolve(Response.json(accepted(2)));
    }
    if (url.pathname === "/v1/sessions") return Promise.resolve(Response.json({ sessions: [] }));
    return Promise.reject(new Error(`unexpected ${url.pathname}`));
  });
  const signer = { publicKey: DEVICE, signRequest: () => "Rime test" };
  const api = new ApiClient("https://rime.example", 1, signer, transport, "https://rime.example");
  return { api, starts };
}

function settingsWith(log: FakeLog, api: ApiClient) {
  return { api, log, accountId: ACCOUNT, signerKey: SIGNER } satisfies ClientSettings;
}

/** ログに仮記録を書き、その写しを返す（版 2、P の由来は append）。`repair` は写しの束縛（無ければ欄なし）。 */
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
    v: 2,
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

/** 保存に書いた写しの段階。 */
function stageOf(value: string): unknown {
  const parsed: unknown = JSON.parse(value);
  return typeof parsed === "object" && parsed !== null && "stage" in parsed
    ? parsed.stage
    : undefined;
}

/** 進めたもの（開始の要求・追記した記録の種類）。 */
function progress(log: FakeLog, starts: number[], from = 0) {
  return { starts: starts.length, written: log.written.slice(from).map(({ kind }) => kind) };
}

/** 止めた段階の文（`repairedText`）。 */
const REPAIRED_STAGE_TEXT = {
  provisional: "承認の記録の送り直しから先を送らずに止めました",
  http: "開始の要求から先を送らずに止めました",
  confirm: "確定の記録から先を送らずに止めました",
  cancel: "取り消しの記録から先を送らずに止めました",
} as const;

const unbound: [string, (latest: SyncHead | undefined) => Partial<PendingApproval>][] = [
  ["復旧の後の ID の無い写し", () => ({})],
  ["旧い復旧の ID の写し", () => ({ repair: OLD })],
  [
    "別の位置の同じ hash",
    (latest) => ({ repair: { seq: (latest?.seq ?? 0) + 1, hash: latest?.hash ?? "" } }),
  ],
  [
    "同じ位置の別の hash",
    (latest) => ({ repair: { seq: latest?.seq ?? 0, hash: "43".repeat(32) } }),
  ],
];

// ───── 照合の規則 ─────

test("the binding compares both seq and hash, and two absent IDs (no repair crossed) match", () => {
  expect(boundToRepair({}, {})).toBe(true);
  expect(boundToRepair({ repair: LATEST }, { repair: { ...LATEST } })).toBe(true);
  expect(boundToRepair({ repair: LATEST }, {})).toBe(false);
  expect(boundToRepair({}, { repair: LATEST })).toBe(false);
  expect(boundToRepair({ repair: LATEST }, { repair: OLD })).toBe(false);
  expect(boundToRepair({ repair: LATEST }, { repair: { ...LATEST, seq: LATEST.seq + 1 } })).toBe(
    false,
  );
  expect(boundToRepair({ repair: LATEST }, { repair: { ...LATEST, hash: "43".repeat(32) } })).toBe(
    false,
  );
});

// ───── 復旧の無いアカウント（今の形のまま） ─────

test("an account without a repair resumes an ID-less copy as before: one start and the confirmation", async () => {
  const log = new FakeLog();
  const { api, starts } = fakeApi();
  const settings = settingsWith(log, api);
  const op = await copyOf(log);
  expect(writeCopy(settings, op)).toBe("saved");
  const mark = log.written.length;
  expect(await resumeApprovals(settings)).toBe(1);
  expect(progress(log, starts, mark)).toEqual({ starts: 1, written: ["confirm_session"] });
  expect(loadPending(settings)).toEqual([]);
});

test("a copy saved without the repair field (the shape before this change) still parses", () => {
  const log = new FakeLog();
  const settings = settingsWith(log, fakeApi().api);
  const operationId = "0f".repeat(16);
  localStorage.setItem(
    `rime.settings-approval/2/${ACCOUNT}/${operationId}`,
    JSON.stringify({
      v: 2,
      operationId,
      accountId: ACCOUNT,
      signerKey: SIGNER,
      deviceKey: DEVICE,
      client: CLIENT,
      expectedGeneration: 1,
      kind: "reauthorize",
      permissions,
      provisionalSeq: 3,
      provisionalFrom: "append",
      startBy: NOW + 60,
      stage: "http",
    }),
  );
  expect(readCopy(settings, operationId)).toMatchObject({ operationId, stage: "http" });
  expect(readCopy(settings, operationId)?.repair).toBeUndefined();
  // 壊れた束縛の欄は、写しごと読まない（ほかの壊れた欄と同じ）。
  localStorage.setItem(
    `rime.settings-approval/2/${ACCOUNT}/${operationId}`,
    JSON.stringify({ ...readCopy(settings, operationId), repair: { seq: "9", hash: 1 } }),
  );
  expect(readCopy(settings, operationId)).toBeUndefined();
});

// ───── 束縛されていない写しは、どの段階でも進めない ─────

test.each(["provisional", "http", "confirm", "cancel"] as const)(
  "after a repair, unbound %s copies send nothing, write nothing, are removed and report repaired",
  async (stage) => {
    for (const [, shape] of unbound) {
      const log = new FakeLog(LATEST);
      const { api, starts } = fakeApi();
      const settings = settingsWith(log, api);
      let op: PendingApproval;
      if (stage === "provisional") {
        // 仮記録の追記の結果が分からない写し。head は送ったときのまま（送り直しの対象。仮の許可を書き直す段階）。
        const { provisionalSeq: _p, provisionalFrom: _f, ...rest } = await copyOf(log);
        log.pending.clear();
        log.written.length = 0;
        op = {
          ...rest,
          ...shape(log.repair),
          stage,
          sentHead: { seq: log.seq, hash: "00".repeat(32) },
        };
      } else {
        const base = await copyOf(log, { stage, ...shape(log.repair) });
        op = stage === "cancel" ? { ...base, cancelReason: "conflict" } : base;
      }
      expect(writeCopy(settings, op)).toBe("saved");
      const mark = log.written.length;
      const failures: unknown[] = [];
      await expect(
        resumeApprovals(settings, (_, failure) => {
          failures.push(failure);
        }),
      ).rejects.toBeInstanceOf(ApprovalRepaired);
      expect(failures).toEqual([expect.any(ApprovalRepaired)]);
      expect(progress(log, starts, mark)).toEqual({ starts: 0, written: [] });
      expect(loadPending(settings)).toEqual([]);
      expect(await reapprovalOutcome(settings, op, failures[0])).toBe("repaired");
      // 照合しても、写しを書き戻さない。
      expect(await reapprovalOutcome(settings, op)).toBe("repaired");
      expect(loadPending(settings)).toEqual([]);
      // 止めた段階と、写しを消せたことだけを言う。
      expect(failures[0]).toMatchObject({ stage, removed: true });
      const text = approvalFailureText(failures[0], false);
      expect(text).toContain(REPAIRED_STAGE_TEXT[stage]);
      expect(text).toContain("記録は片付けました");
      expect(text).not.toContain("確かめられていません");
    }
  },
);

test.each([
  ["another device's http copy", { stage: "http", deviceKey: "ee".repeat(32) }],
  ["an expired http copy", { stage: "http", startBy: NOW - 1 }],
  ["another device's confirm copy", { stage: "confirm", deviceKey: "ee".repeat(32) }],
] as const)(
  "after a repair, %s is removed without being rewritten to the cancel stage",
  async (_name, overrides) => {
    const log = new FakeLog(LATEST);
    const { api, starts } = fakeApi();
    const settings = settingsWith(log, api);
    const op = await copyOf(log, overrides);
    writeCopy(settings, op);
    const mark = log.written.length;
    const writes = vi.spyOn(localStorage, "setItem");
    await expect(resumeApprovals(settings)).rejects.toBeInstanceOf(ApprovalRepaired);
    expect(writes.mock.calls.map(([, value]) => stageOf(value))).not.toContain("cancel");
    expect(progress(log, starts, mark)).toEqual({ starts: 0, written: [] });
    expect(loadPending(settings)).toEqual([]);
  },
);

test("an unbound confirm copy of another device held only in memory is not rewritten to the cancel stage", async () => {
  const log = new FakeLog(LATEST);
  const { api, starts } = fakeApi();
  const settings = settingsWith(log, api);
  const op = await copyOf(log, { stage: "confirm", deviceKey: "ee".repeat(32) });
  const mark = log.written.length;
  // 保存には無い（メモリの写しだけ）。
  const writes = vi.spyOn(localStorage, "setItem");
  await expect(continueApproval(settings, op)).rejects.toBeInstanceOf(ApprovalRepaired);
  expect(writes.mock.calls.map(([, value]) => stageOf(value))).not.toContain("cancel");
  expect(readCopy(settings, op.operationId)).toBeUndefined();
  expect(progress(log, starts, mark)).toEqual({ starts: 0, written: [] });
});

test("a device with no repair crossed does not advance a copy bound to some repair", async () => {
  const log = new FakeLog();
  const { api, starts } = fakeApi();
  const settings = settingsWith(log, api);
  const op = await copyOf(log, { repair: LATEST });
  writeCopy(settings, op);
  const mark = log.written.length;
  await expect(resumeApprovals(settings)).rejects.toBeInstanceOf(ApprovalRepaired);
  expect(progress(log, starts, mark)).toEqual({ starts: 0, written: [] });
});

test("a copy bound to the latest repair resumes: one start and the confirmation", async () => {
  const log = new FakeLog(LATEST);
  const { api, starts } = fakeApi();
  const settings = settingsWith(log, api);
  const op = await copyOf(log, { repair: LATEST });
  writeCopy(settings, op);
  const mark = log.written.length;
  expect(await resumeApprovals(settings)).toBe(1);
  expect(progress(log, starts, mark)).toEqual({ starts: 1, written: ["confirm_session"] });
  expect(await reapprovalOutcome(settings, op)).toBe("reapproved");
});

// ───── 新しい写しの束縛（F4 の再現の形） ─────

test("approveClient binds the copy to the latest repair of the snapshot that wrote its provisional record", async () => {
  const log = new FakeLog(LATEST);
  let lose = true;
  const { api, starts } = fakeApi({ drop: () => lose });
  const settings = settingsWith(log, api);
  await expect(
    approveClient(settings, CLIENT, "reauthorize", permissions, { generation: 1, basis: NOW }),
  ).rejects.toBeDefined();
  const [copy] = loadPending(settings);
  expect(copy).toMatchObject({ stage: "http", repair: LATEST });
  // 通信を戻して再開すると、同じ写しの開始の要求は一回。
  lose = false;
  expect(await resumeApprovals(settings)).toBe(1);
  expect(starts).toHaveLength(1);
  expect(log.written.map(({ kind }) => kind)).toEqual(["approve_session", "confirm_session"]);
});

test("approveClient on an account without a repair keeps the copy without the field", async () => {
  const log = new FakeLog();
  const { api } = fakeApi({ drop: () => true });
  const settings = settingsWith(log, api);
  await expect(
    approveClient(settings, CLIENT, "reauthorize", permissions, { generation: 1, basis: NOW }),
  ).rejects.toBeDefined();
  const [copy] = loadPending(settings);
  expect(copy?.stage).toBe("http");
  expect(copy !== undefined && "repair" in copy).toBe(false);
});

test("a provisional record written after the log crossed a repair binds the copy to that repair", async () => {
  const log = new FakeLog(OLD);
  const { api, starts } = fakeApi({ drop: () => true });
  const settings = settingsWith(log, api);
  // 一覧を見せた後、仮記録を送る前の読み取りで、復旧を越えた。
  log.beforeRead = () => {
    log.crossRepair();
  };
  await expect(
    approveClient(settings, CLIENT, "reauthorize", permissions, { generation: 1, basis: NOW }),
  ).rejects.toBeDefined();
  expect(loadPending(settings)).toMatchObject([{ repair: log.repair }]);
  expect(starts).toHaveLength(0);
});

// ───── 照合は、送る・書く直前のスナップショットで行う ─────

test("a repair crossed between the stored copy and the start request stops the start", async () => {
  const log = new FakeLog();
  const { api, starts } = fakeApi();
  const settings = settingsWith(log, api);
  const op = await copyOf(log);
  writeCopy(settings, op);
  const mark = log.written.length;
  // 送る直前の読み取り（開始の要求の署名の前）で、復旧を越えた。
  log.beforeRead = () => {
    log.crossRepair();
  };
  await expect(continueApproval(settings, op)).rejects.toBeInstanceOf(ApprovalRepaired);
  expect(progress(log, starts, mark)).toEqual({ starts: 0, written: [] });
  expect(loadPending(settings)).toEqual([]);
});

test("a repair crossed after the start and before the confirmation writes no confirmation", async () => {
  const log = new FakeLog();
  const { api, starts } = fakeApi({
    onStart: () => {
      log.beforeRead = () => {
        // 開始の要求の後の、確定の前の読み取り。仮記録は H+1 で閉じる。
        log.crossRepair();
      };
    },
  });
  const settings = settingsWith(log, api);
  const op = await copyOf(log);
  writeCopy(settings, op);
  const mark = log.written.length;
  const failure = await continueApproval(settings, op).then(
    () => null,
    (cause: unknown) => cause,
  );
  expect(failure).toBeInstanceOf(ApprovalRepaired);
  expect(progress(log, starts, mark)).toEqual({ starts: 1, written: [] });
  expect(loadPending(settings)).toEqual([]);
  // 開始の要求は一度送った。言うのは、確定から先を止めたことと、写しを消せたことだけ。
  expect(failure).toMatchObject({ stage: "confirm", removed: true });
  const text = approvalFailureText(failure, false);
  expect(text).toContain(REPAIRED_STAGE_TEXT.confirm);
  expect(text).not.toContain("開始の要求");
});

test("when the unbound copy cannot be removed, the outcome does not claim it was cleaned up", async () => {
  const log = new FakeLog(LATEST);
  const pending = memoryStorage();
  const { api, starts } = fakeApi();
  const settings = { ...settingsWith(log, api), pending };
  const op = await copyOf(log);
  writeCopy(settings, op);
  const mark = log.written.length;
  pending.fail("remove", true);
  const failure = await continueApproval(settings, op).then(
    () => null,
    (cause: unknown) => cause,
  );
  expect(failure).toMatchObject({ stage: "http", removed: false });
  expect(progress(log, starts, mark)).toEqual({ starts: 0, written: [] });
  const text = approvalFailureText(failure, false);
  expect(text).toContain("確かめられていません");
  expect(text).not.toContain("片付けました");
  expect(await reapprovalOutcome(settings, op, failure)).toBe("repaired_kept");
  // 照合し直しても、消せなければ同じ。消せたら repaired。
  expect(await reapprovalOutcome(settings, op)).toBe("repaired_kept");
  expect(readCopy(settings, op.operationId)).toBeDefined();
  pending.fail("remove", false);
  expect(await reapprovalOutcome(settings, op)).toBe("repaired");
  expect(readCopy(settings, op.operationId)).toBeUndefined();
  expect(REPAIRED).toContain("片付けました");
  expect(REPAIRED_KEPT).toContain("確かめられていません");
});

test("a repair crossed before the cancellation writes no cancellation and claims no stop", async () => {
  const log = new FakeLog();
  const { api, starts } = fakeApi();
  const settings = settingsWith(log, api);
  const op = await copyOf(log, { stage: "cancel", cancelReason: "conflict" });
  writeCopy(settings, op);
  const mark = log.written.length;
  log.beforeRead = () => {
    log.crossRepair();
  };
  const failure = await continueApproval(settings, op).then(
    () => null,
    (cause: unknown) => cause,
  );
  expect(failure).toBeInstanceOf(ApprovalRepaired);
  expect(failure).not.toBeInstanceOf(ApprovalStopped);
  expect(progress(log, starts, mark)).toEqual({ starts: 0, written: [] });
});

test("cancelling a proven provisional record after a repair binds its copy to the current repair", async () => {
  const log = new FakeLog(LATEST);
  const { api } = fakeApi();
  const settings = settingsWith(log, api);
  const op = await copyOf(log, { repair: LATEST });
  const pending = log.pending.get(op.operationId);
  if (pending?.record.kind !== "approve_session") throw new Error("no provisional record");
  await expect(
    cancelMarkedApproval(
      settings,
      CLIENT,
      { seq: log.seq, hash: "00".repeat(32) },
      { originSeq: pending.originSeq, record: pending.record },
    ),
  ).rejects.toBeInstanceOf(ApprovalStopped);
  expect(log.written.at(-1)).toEqual({ kind: "cancel_session", operationId: op.operationId });
});

// ───── L113 の一回性（docs/send-once.md）: 束縛の照合を足しても、同じ写しの守りは弱まらない ─────
// どれも、最新の復旧を越えた端末（スナップショットの repair）の、その復旧に束縛された写しで確かめる。

/** 同じブラウザの二つの文書: 同じ保存・同じ Web Lock・同じログ。開始の要求は文書ごとの通信で数え、合計も返す。 */
function twoDocuments(log: FakeLog, options: { drop?: () => boolean; onStart?: () => void } = {}) {
  const a = fakeApi(options);
  const b = fakeApi(options);
  return {
    a: settingsWith(log, a.api),
    b: settingsWith(log, b.api),
    starts: () => a.starts.length + b.starts.length,
  };
}

test("L113 double send: two documents resuming the same bound copy at once send one start and one confirmation", async () => {
  const log = new FakeLog(LATEST);
  const { a, b, starts } = twoDocuments(log);
  const op = await copyOf(log, { repair: LATEST });
  writeCopy(a, op);
  const mark = log.written.length;
  const results = await Promise.allSettled([resumeApprovals(a), resumeApprovals(b)]);
  expect(results.map((result) => result.status)).toEqual(["fulfilled", "fulfilled"]);
  expect(starts()).toBe(1);
  expect(log.written.slice(mark).map(({ kind }) => kind)).toEqual(["confirm_session"]);
});

test("L113 other tab: a page holding the http copy in memory does not start again after another page saved the confirm stage", async () => {
  const log = new FakeLog(LATEST);
  const { a, b, starts } = twoDocuments(log);
  const op = await copyOf(log, { repair: LATEST });
  writeCopy(a, op);
  // b は開始の要求を送り、confirm の段階を保存したが、確定の追記の前に終わった。
  const confirm = log.pending.get(op.operationId);
  let interrupted = false;
  const original = log.appendDecision.bind(log);
  log.appendDecision = (after, decision) => {
    if (decision.kind === "confirm_session" && !interrupted) {
      interrupted = true;
      return Promise.resolve({ result: "unavailable", reason: "transport" });
    }
    return original(after, decision);
  };
  await expect(continueApproval(b, op)).rejects.toBeDefined();
  expect(starts()).toBe(1);
  expect(readCopy(a, op.operationId)?.stage).toBe("confirm");
  expect(log.pending.get(op.operationId)).toEqual(confirm);
  // a のメモリの写しは http のまま。保存の confirm を選び、開始の要求を送り直さない。
  await continueApproval(a, op);
  expect(starts()).toBe(1);
  expect(log.written.filter(({ kind }) => kind === "confirm_session")).toHaveLength(1);
  expect(loadPending(a)).toEqual([]);
});

test("L113 other tab: a page holding a bound confirm copy in memory follows the cancel stage another page saved", async () => {
  const log = new FakeLog(LATEST);
  const { a, b, starts } = twoDocuments(log);
  const op = await copyOf(log, { stage: "confirm", repair: LATEST });
  // 別のページ（b）が同じ操作を cancel の段階にして保存した。a のメモリの写しは confirm のまま。
  writeCopy(b, { ...op, stage: "cancel", cancelReason: "changed" });
  const mark = log.written.length;
  await expect(continueApproval(a, op)).rejects.toBeInstanceOf(ApprovalStopped);
  expect(progress(log, [], mark).written).toEqual(["cancel_session"]);
  expect(starts()).toBe(0);
});

test("L113 reload: after a start whose confirmation was lost, a reloaded page confirms without a second start", async () => {
  const log = new FakeLog(LATEST);
  const { a, starts } = twoDocuments(log);
  const op = await copyOf(log, { repair: LATEST });
  writeCopy(a, op);
  const original = log.appendDecision.bind(log);
  let lost = true;
  log.appendDecision = (after, decision) =>
    decision.kind === "confirm_session" && lost
      ? Promise.resolve({ result: "unavailable", reason: "transport" })
      : original(after, decision);
  await expect(resumeApprovals(a)).rejects.toBeDefined();
  expect(starts()).toBe(1);
  // 再読み込み: 新しい文書が、保存から同じ写しを再開する。
  lost = false;
  const fresh = fakeApi();
  const reloaded = settingsWith(log, fresh.api);
  expect(await resumeApprovals(reloaded)).toBe(1);
  expect(starts() + fresh.starts.length).toBe(1);
  expect(log.written.filter(({ kind }) => kind === "confirm_session")).toHaveLength(1);
  expect(readCopy(reloaded, op.operationId)).toBeUndefined();
});

test("L113 storage failure: an unreadable store sends no start for a bound copy, and the same ID proceeds once after recovery", async () => {
  const log = new FakeLog(LATEST);
  const pending = memoryStorage();
  const { api, starts } = fakeApi();
  const settings = { ...settingsWith(log, api), pending };
  const op = await copyOf(log, { repair: LATEST });
  writeCopy(settings, op);
  pending.fail("get", true);
  await expect(continueApproval(settings, op)).rejects.toMatchObject({ code: "storage_failed" });
  expect(starts).toHaveLength(0);
  pending.fail("get", false);
  await continueApproval(settings, op);
  expect(starts).toHaveLength(1);
  expect(log.written.filter(({ kind }) => kind === "confirm_session")).toHaveLength(1);
});

test("L113 storage failure: an unbound cancel copy held in memory writes no cancellation while the store is unreadable", async () => {
  const log = new FakeLog(LATEST);
  const pending = memoryStorage();
  const { api, starts } = fakeApi();
  const settings = { ...settingsWith(log, api), pending };
  const op = await copyOf(log, { stage: "cancel", cancelReason: "conflict" });
  const mark = log.written.length;
  pending.fail("get", true);
  await expect(continueApproval(settings, op)).rejects.toBeInstanceOf(ApprovalRepaired);
  expect(progress(log, starts, mark)).toEqual({ starts: 0, written: [] });
});

test("L113 send gate: resuming a bound copy from HTTP holds the section mark before the start request", async () => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  const log = new FakeLog(LATEST);
  const seen = Promise.withResolvers<unknown>();
  const { api, starts } = fakeApi({
    onStart: () => {
      void (async () => {
        seen.resolve((await clientBasis(ACCOUNT)).targets.get(CLIENT)?.marker);
      })();
    },
  });
  const settings = withClientResumes({ ...settingsWith(log, api), locks: navigator.locks });
  const op = await copyOf(log, { repair: LATEST });
  writeCopy(settings, op);
  const mark = log.written.length;
  expect(await resumeApprovals(settings)).toBe(1);
  expect(starts).toHaveLength(1);
  expect(await seen.promise).toMatchObject({ state: "sending" });
  expect(progress(log, starts, mark).written).toEqual(["confirm_session"]);
});
