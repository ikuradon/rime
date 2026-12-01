/* oxlint-disable eslint/max-lines, eslint/max-lines-per-function, typescript/no-unsafe-type-assertion -- 試験: 権限ログと保存の作り物を、一つのファイルに順に書く */
// 接続アプリの結果不明の印（docs/send-once.md §2.2・§3）。試みの状態の表は `client-once.ts` の関数で、保存・照合・再開は
// 製品の入口（`client-send-gate.ts` の `withClientSection`・`recheckClient`・`resumeClientMark`）で確かめる（L131）。
import type { SyncHead } from "@rime/api-types";
import { IDBFactory, IDBObjectStore } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";
import { ApiClient } from "../api/index.ts";
import { clientMarkStore } from "../storage/index.ts";
import type {
  AppendResult,
  LogDecision,
  LogRecord,
  PermissionLog,
  PermissionSnapshot,
} from "../sync/index.ts";
import {
  attemptState,
  classifyReply,
  indexedDbMarks,
  MarkUnwritable,
  outcomeOf,
  readMarks,
  resetOnceTable,
  viewMark,
  type ClientMark,
} from "./client-once.ts";
import { ClientDeferred, PermissionLogStopped, type ClientSettings } from "./client-settings.ts";
import { recheckClient, resumeClientMark, withClientSection } from "./client-send-gate.ts";
import { fakeLocks } from "./send-gate-test-support.ts";

const ACCOUNT = "aa".repeat(32);
const CLIENT = "ab".repeat(32);
type Restrict = Extract<LogDecision, { kind: "restrict" }>;
const block: Restrict = {
  kind: "restrict",
  client: CLIENT,
  effect: { kind: "block" },
  operationId: "op-1",
};
const H: SyncHead = { seq: 10, hash: "0a".repeat(32) };

function snapshot(
  head: SyncHead,
  successor?: { record: LogRecord; parent: string },
): PermissionSnapshot {
  return {
    head,
    anchor: new Uint8Array(),
    clients: new Map(),
    pending: new Map(),
    secrets: new Set(),
    successorOf: (after: SyncHead) =>
      successor !== undefined && successor.parent === after.hash && head.seq > after.seq
        ? { kind: "record", seq: after.seq + 1, record: successor.record }
        : undefined,
    currentRequest: () => {},
  } as unknown as PermissionSnapshot;
}

function fakeLog(
  replies: AppendResult[],
  head: () => PermissionSnapshot | null,
): PermissionLog & {
  sent: SyncHead[];
} {
  const sent: SyncHead[] = [];
  return {
    sent,
    catchUp: () => {
      const current = head();
      return Promise.resolve(
        current === null
          ? { result: "unavailable" as const, reason: "transport" as const }
          : { result: "current" as const, snapshot: current },
      );
    },
    appendDecision: (after: PermissionSnapshot) => {
      sent.push({ ...after.head });
      return Promise.resolve(replies.shift() ?? { result: "unavailable", reason: "transport" });
    },
    issueBunkerSecret: () => Promise.resolve({ result: "invalid_secret" }),
  } as unknown as PermissionLog & { sent: SyncHead[] };
}

const locks = fakeLocks();
function settingsWith(log: PermissionLog): ClientSettings {
  return {
    api: new ApiClient("https://test.example", 1),
    log,
    accountId: ACCOUNT,
    signerKey: "cc".repeat(32),
    locks,
  };
}

/** 外側の鍵の下の一回の (C)（ログへの追記を一つ送る）。 */
function sendOnce(log: PermissionLog, decision: LogDecision = block): Promise<AppendResult> {
  return withClientSection(settingsWith(log), CLIENT, async (scoped) =>
    scoped.log.appendDecision(await scoped.log.catchUp().then(currentSnapshot), decision),
  );
}

function currentSnapshot(
  result: Awaited<ReturnType<PermissionLog["catchUp"]>>,
): PermissionSnapshot {
  if (result.result !== "current") throw new Error("log unavailable");
  return result.snapshot;
}

/** その試みの書き込みだけを、IndexedDB の取引ごと失敗させる。 */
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

/** 世代を発行して印を片付ける書き込み。 */
function publicationWrite(value: object): boolean {
  return "marker" in value && value.marker === null;
}

/** 同じ印に二つ目の試み（送り直しの H）を足す書き込み。 */
function secondAttemptWrite(value: object): boolean {
  return "attempts" in value && Array.isArray(value.attempts) && value.attempts.length === 2;
}

/** 試みの応答を足す書き込み。 */
function replyWrite(value: object): boolean {
  return (
    "attempts" in value &&
    Array.isArray(value.attempts) &&
    value.attempts.some(
      (attempt: unknown) => typeof attempt === "object" && attempt !== null && "reply" in attempt,
    )
  );
}

/** 印ごとの試み（区間 ID は、あることだけを見る）。 */
function attemptsOf(marks: readonly ClientMark[]) {
  return marks.map(({ attempts }) =>
    attempts.map(({ section, ...rest }) => ({ ...rest, section: typeof section })),
  );
}

beforeEach(() => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  resetOnceTable();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("試みと操作の状態（2.3 の 2 の表、4.4 の 29、5.2.1 の 3）", () => {
  test("応答の分け方: 着いた・着かなかった・照合できない衝突・応答なし", () => {
    const record = (operationId: string): AppendResult => ({
      result: "tag_taken",
      seq: 11,
      collision: { kind: "record", record: { ...block, operationId }, matchedTags: [] },
    });
    expect(classifyReply({ result: "appended", seq: 11 }, block)).toBe("landed");
    expect(classifyReply(record("op-1"), block)).toBe("landed");
    expect(classifyReply(record("other"), block)).toBe("refused");
    expect(
      classifyReply(
        {
          result: "tag_taken",
          seq: 11,
          collision: { kind: "checkpoint", requests: [], matchedTags: [] },
        },
        block,
      ),
    ).toBe("collided");
    for (const reply of [
      { result: "behind", head: 11 },
      { result: "rotation_required", member_version: 2 },
      { result: "invalid_secret" },
      { result: "invalid_request", reason: "decision" },
    ] as const)
      expect(classifyReply(reply, block)).toBe("refused");
    expect(classifyReply({ result: "unavailable", reason: "transport" }, block)).toBe("none");
  });

  test("応答の無い試みは、検証済みのログの head と H の後続で決める", () => {
    const attempt = { seq: H.seq, hash: H.hash };
    expect(attemptState(attempt, block)).toBe("reachable");
    expect(attemptState(attempt, block, null)).toBe("unverifiable");
    expect(attemptState(attempt, block, snapshot(H))).toBe("reachable");
    expect(attemptState(attempt, block, snapshot({ seq: 10, hash: "ff".repeat(32) }))).toBe(
      "unverifiable",
    );
    const after = { seq: 11, hash: "0b".repeat(32) };
    expect(attemptState(attempt, block, snapshot(after, { record: block, parent: H.hash }))).toBe(
      "landed",
    );
    expect(
      attemptState(
        attempt,
        block,
        snapshot(after, { record: { ...block, operationId: "other" }, parent: H.hash }),
      ),
    ).toBe("not_landed");
    expect(attemptState(attempt, block, snapshot({ seq: 12, hash: "0c".repeat(32) }))).toBe("gone");
  });

  test("操作の状態: 一つでも着けば記録済み。送った試みのすべてが着かなかったときだけ記録なし。ほかは結果不明", () => {
    expect(outcomeOf(["not_landed", "landed"])).toBe("recorded");
    expect(outcomeOf(["not_landed", "not_landed"])).toBe("not_recorded");
    expect(outcomeOf(["not_landed", "gone"])).toBe("unknown");
    expect(outcomeOf(["not_landed", "reachable"])).toBe("unknown");
    // 本文を照合できない衝突からは、記録なしを導かない（5.2.1 の 3）。
    expect(outcomeOf(["collided"])).toBe("unknown");
    expect(outcomeOf(["not_landed", "collided"])).toBe("unknown");
  });
});

describe("送る順と保存の失敗（4.4 の 28。`withClientSection`）", () => {
  test("H を書き終えてから送り、応答も書く。区間の外の追記は書かない", async () => {
    const seen: ClientMark[][] = [];
    const inner = fakeLog([{ result: "invalid_secret" }], () => snapshot(H));
    const original = inner.appendDecision.bind(inner);
    inner.appendDecision = async (after, decision) => {
      seen.push(await readMarks(ACCOUNT));
      return original(after, decision);
    };
    // 片付けを止めて、応答を書いた後の印を読めるようにする。
    const storage = failWrites(publicationWrite);
    await sendOnce(inner);
    expect(seen.map((marks) => attemptsOf(marks))).toEqual([[[{ ...H, section: "string" }]]]);
    expect(attemptsOf(await readMarks(ACCOUNT))).toEqual([
      [{ ...H, section: "string", reply: "refused" }],
    ]);
    storage.mockRestore();
    // 区間を通らない追記は、印を書かない（門の入口は `withClientSection` だけ）。
    await inner.appendDecision(snapshot(H), { ...block, operationId: "op-2" });
    expect(await readMarks(ACCOUNT)).toHaveLength(1);
  });

  test("(b) 1 回目が応答なしで、送り直し（2 回目）の H だけ書けない: 2 回目は送らず、1 回目の印を残す", async () => {
    // 1 回目: 外側の鍵の下の (C)。追記の応答が無い（H は進まない）。
    const first = fakeLog([], () => snapshot(H));
    await expect(sendOnce(first)).resolves.toMatchObject({ result: "unavailable" });
    expect(first.sent).toEqual([H]);
    expect(attemptsOf(await readMarks(ACCOUNT))).toEqual([[{ ...H, section: "string" }]]);
    // 別の文書: 「確かめる」で head が H のまま → 「前の操作を続ける」。その送り直しの H の保存だけが失敗する。
    resetOnceTable();
    const [view] = (await recheck(() => snapshot(H))).pending;
    expect(view?.resend).toBeDefined();
    const second = fakeLog([{ result: "appended", seq: 11 }], () => snapshot(H));
    const storage = failWrites(secondAttemptWrite);
    const failure = await resumeClientMark(settingsWith(second), required(view)).catch(
      (cause: unknown) => cause,
    );
    storage.mockRestore();
    // 2 回目は送らない。前の試みが送られているので「操作を始めませんでした」の分類（first）にしない。
    expect(failure).toBeInstanceOf(MarkUnwritable);
    expect((failure as MarkUnwritable).first).toBe(false);
    expect(second.sent).toEqual([]);
    // 区間が終わった後も、着き得る 1 回目の印（同じ H・応答なし）が残り、門は閉じたまま。
    expect(attemptsOf(await readMarks(ACCOUNT))).toEqual([[{ ...H, section: "string" }]]);
    await expect(
      withClientSection(settingsWith(second), CLIENT, (_, begin) =>
        begin({ accountId: ACCOUNT, targets: new Map(), blocked: new Set<string>() }),
      ),
    ).rejects.toMatchObject({ reason: "pending" });
    expect(second.sent).toEqual([]);
  });

  test("(c) 応答の後に応答を書けない: 印の試みは「応答なし」のまま残り、別の文書は「確かめる」で決める", async () => {
    const inner = fakeLog([{ result: "appended", seq: 11 }], () => snapshot(H));
    const storage = failWrites(replyWrite);
    const reply = await sendOnce(inner);
    storage.mockRestore();
    expect(reply.result).toBe("appended");
    expect(attemptsOf(await readMarks(ACCOUNT))).toEqual([[{ ...H, section: "string" }]]);
    // 別の文書: 保存した印だけを読み、検証済みのログ（H の後続がこの記録）で決める。
    resetOnceTable();
    const after = snapshot({ seq: 11, hash: "0b".repeat(32) }, { record: block, parent: H.hash });
    const result = await recheckClient(settingsWith(fakeLog([], () => after)), CLIENT, () =>
      Promise.resolve(null),
    );
    expect(result.settled).toEqual(["recorded"]);
    expect(await readMarks(ACCOUNT)).toEqual([]);
  });

  test("(e) 印を外す書き込みに失敗: 印は残り、門は閉じたまま", async () => {
    await pendingMark([{ seq: 10, hash: H.hash, reply: "refused" }]);
    const log = fakeLog([], () => snapshot(H));
    const storage = failWrites(publicationWrite);
    const result = await recheckClient(settingsWith(log), CLIENT, () => Promise.resolve(null));
    storage.mockRestore();
    expect(result).toMatchObject({
      settled: [],
      pending: [{ outcome: "not_recorded" }],
      publicationFailed: true,
    });
    await expect(
      withClientSection(settingsWith(log), CLIENT, (_, begin) => begin(result.basis)),
    ).rejects.toMatchObject({ reason: "pending" });
  });
});

describe("門（2.3 の 1・2。`withClientSection` の `begin`）", () => {
  test("(d) 印と世代を読めない: そのアカウントのどの対象も止める", async () => {
    await clientMarkStore.put({
      key: `client:${ACCOUNT}:${CLIENT}`,
      v: 1,
      generation: 5,
      marker: null,
    } as never);
    const log = fakeLog([], () => snapshot(H));
    const listed = { accountId: ACCOUNT, targets: new Map(), blocked: new Set<string>() };
    const results = await Promise.allSettled(
      [CLIENT, "ef".repeat(32)].map((target) =>
        withClientSection(settingsWith(log), target, (_, begin) => begin(listed)),
      ),
    );
    expect(results).toMatchObject([
      { status: "rejected", reason: { reason: "unreadable" } },
      { status: "rejected", reason: { reason: "unreadable" } },
    ]);
    expect(log.sent).toEqual([]);
  });

  test("同じ文書で同じ対象の区間が走っている間は、次の区間を保留する", async () => {
    const log = fakeLog([], () => snapshot(H));
    const release = Promise.withResolvers<void>();
    const running = withClientSection(settingsWith(log), CLIENT, () => release.promise);
    await expect(
      withClientSection(settingsWith(log), CLIENT, () => Promise.resolve()),
    ).rejects.toMatchObject({ reason: "local" });
    release.resolve();
    await running;
    expect(log.sent).toEqual([]);
  });
});

/** その対象の印を一つ置く（試みの列を選ぶ。区間の無い、旧い形の印）。 */
async function pendingMark(
  attempts: ClientMark["attempts"],
  decision: Restrict = block,
): Promise<ClientMark> {
  const mark = {
    key: `${ACCOUNT}:${CLIENT}:${decision.operationId}`,
    accountId: ACCOUNT,
    client: CLIENT,
    operationId: decision.operationId,
    decision,
    attempts,
  };
  await indexedDbMarks.put(mark);
  return mark;
}

function recheck(head: () => PermissionSnapshot | null) {
  return recheckClient(settingsWith(fakeLog([], head)), CLIENT, () => Promise.resolve(null));
}

describe("「確かめる」と「前の操作を続ける」（4.4 の 26・29・30。`recheckClient`・`resumeClientMark`）", () => {
  test.each([
    ["head が H のまま", (): PermissionSnapshot | null => snapshot(H), [], 1],
    [
      "後続がこの記録",
      (): PermissionSnapshot | null =>
        snapshot({ seq: 11, hash: "0b".repeat(32) }, { record: block, parent: H.hash }),
      ["recorded"],
      0,
    ],
    [
      "後続が別の記録",
      () =>
        snapshot(
          { seq: 11, hash: "0b".repeat(32) },
          { record: { ...block, operationId: "x" }, parent: H.hash },
        ),
      ["not_recorded"],
      0,
    ],
    [
      "head が先だが後続を持たない",
      (): PermissionSnapshot | null => snapshot({ seq: 13, hash: "0d".repeat(32) }),
      ["unknown"],
      0,
    ],
    [
      "head.seq が H で hash が違う",
      (): PermissionSnapshot | null => snapshot({ seq: 10, hash: "ff".repeat(32) }),
      [],
      1,
    ],
  ] as const)("%s", async (_name, head, settled, left) => {
    await pendingMark([{ seq: 10, hash: H.hash }]);
    const result = await recheck(head);
    expect(result.settled).toEqual(settled);
    expect(result.pending).toHaveLength(left);
    expect(await readMarks(ACCOUNT)).toHaveLength(left);
  });

  test("ログを読めない: 照合せず、印を外さない", async () => {
    await pendingMark([{ seq: 10, hash: H.hash }]);
    await expect(recheck(() => null)).rejects.toBeInstanceOf(PermissionLogStopped);
    expect(await readMarks(ACCOUNT)).toHaveLength(1);
  });

  test("29: 着かなかった応答の試みと、応答の無い試み → 結果不明。送り直しが同じ記録の tag_taken → 記録済み", async () => {
    await pendingMark([
      { seq: 9, hash: "09".repeat(32), reply: "refused" },
      { seq: 10, hash: H.hash },
    ]);
    const gone = await recheck(() => snapshot({ seq: 12, hash: "0c".repeat(32) }));
    expect(gone.settled).toEqual(["unknown"]);
    await pendingMark([{ seq: 10, hash: H.hash }], { ...block, operationId: "op-3" });
    const [view] = (await recheck(() => snapshot(H))).pending;
    expect(view?.resend).toBeDefined();
    const inner = fakeLog(
      [
        {
          result: "tag_taken",
          seq: 11,
          collision: { kind: "record", record: { ...block, operationId: "op-3" }, matchedTags: [] },
        },
      ],
      () => snapshot(H),
    );
    const after = await resumeClientMark(settingsWith(inner), required(view));
    expect(inner.sent).toEqual([H]);
    expect(after).toEqual({ outcome: "recorded", kept: false });
    expect(await readMarks(ACCOUNT)).toEqual([]);
  });

  test("「前の操作を続ける」は、検証済みの head が H のときだけ送る", async () => {
    const mark = await pendingMark([{ seq: 10, hash: H.hash }]);
    const view = viewMark(mark, snapshot(H));
    const moved = fakeLog([], () => snapshot({ seq: 12, hash: "0c".repeat(32) }));
    await expect(resumeClientMark(settingsWith(moved), view)).rejects.toBeInstanceOf(
      ClientDeferred,
    );
    expect(moved.sent).toEqual([]);
  });
});

/** 印を一つ置き、「確かめる」の後に「前の操作を続ける」（`fail` は、その間だけ書き込みを失敗させる）。 */
async function resendWith(
  fail?: () => { mockRestore(): void },
): Promise<Awaited<ReturnType<typeof resumeClientMark>>> {
  await pendingMark([{ seq: 10, hash: H.hash }]);
  const [view] = (await recheck(() => snapshot(H))).pending;
  const storage = fail?.();
  try {
    const inner = fakeLog([{ result: "appended", seq: 11 }], () => snapshot(H));
    return await resumeClientMark(settingsWith(inner), required(view));
  } finally {
    storage?.mockRestore();
  }
}

describe("直し 1（t319 の F1・F2）", () => {
  const logout: Restrict = {
    kind: "restrict",
    client: CLIENT,
    effect: { kind: "logout" },
    operationId: "logout-1",
  };
  const after = { seq: 12, hash: "0c".repeat(32) };

  test("F1: 切断の印は、H の後続が別の記録でも「記録なし」と言わない（同じ ID の保存した切断が、印の外で後の位置に着き得る）", async () => {
    await pendingMark([{ seq: 10, hash: H.hash }], logout);
    const other = snapshot(after, { record: { ...block, operationId: "other" }, parent: H.hash });
    const result = await recheck(() => other);
    expect(result.settled).toEqual(["unknown"]);
    expect(await readMarks(ACCOUNT)).toEqual([]);
  });

  test("F1: 着かなかった応答を観測した切断の試みも、印の外の同じ ID の試みを否定できないので「結果不明」", async () => {
    await pendingMark([{ seq: 10, hash: H.hash, reply: "refused" }], logout);
    const result = await recheck(() => snapshot(after));
    expect(result.settled).toEqual(["unknown"]);
  });

  test("F1: 検証済みの同じ記録を確かめられたときだけ「記録済み」", async () => {
    await pendingMark([{ seq: 10, hash: H.hash }], logout);
    const same = snapshot(after, { record: logout, parent: H.hash });
    const result = await recheck(() => same);
    expect(result.settled).toEqual(["recorded"]);
  });

  test("F1: ブロックなど、印の外で同じ ID を送らない操作は、今のとおり「記録なし」を言える", async () => {
    await pendingMark([{ seq: 10, hash: H.hash }]);
    const other = snapshot(after, { record: { ...block, operationId: "other" }, parent: H.hash });
    const result = await recheck(() => other);
    expect(result.settled).toEqual(["not_recorded"]);
  });

  test("F2: 再送の確定を観測した後に印を外せない → 記録の結果と、印が残ったことを別々に返す", async () => {
    const result = await resendWith(() => failWrites(publicationWrite));
    expect(result).toEqual({ outcome: "recorded", kept: true });
    expect(await readMarks(ACCOUNT)).toHaveLength(1);
  });

  test("F2: 再送の確定を観測した後に応答を書けない → 印は「応答なし」のまま残る", async () => {
    const result = await resendWith(() => failWrites(replyWrite));
    expect(result).toEqual({ outcome: "recorded", kept: true });
    const [mark] = await readMarks(ACCOUNT);
    expect(mark?.attempts.every((attempt) => attempt.reply === undefined)).toBe(true);
  });

  test("F2: 外せたときは、印は残らない", async () => {
    const result = await resendWith();
    expect(result).toEqual({ outcome: "recorded", kept: false });
    expect(await readMarks(ACCOUNT)).toEqual([]);
  });
});

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("missing");
  return value;
}
