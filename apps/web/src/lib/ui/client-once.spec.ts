/* oxlint-disable eslint/max-lines, eslint/max-lines-per-function, typescript/no-unsafe-type-assertion -- 試験: 権限ログと保存の作り物を、一つのファイルに順に書く */
// 接続アプリの権限の新しい操作の一回性（docs/ui-s6-plan.md 2.3 の 1・2、4.4 の 26〜30、5.2.1 の 3）。
import type { SyncHead } from "@rime/api-types";
import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";
import type {
  AppendResult,
  LogDecision,
  LogRecord,
  PermissionLog,
  PermissionSnapshot,
} from "../sync/index.ts";
import {
  attemptState,
  beginOnce,
  checkOnce,
  classifyReply,
  completions,
  endOnce,
  markedLog,
  MarkUnwritable,
  onceRun,
  OnceRefused,
  outcomeOf,
  readMarks,
  recheckMarks,
  resendMark,
  resetOnceTable,
  settleTouched,
  targetKey,
  useMarkStore,
  viewMark,
  type ClientMark,
  type MarkStore,
} from "./client-once.ts";
import type { ClientSettings } from "./client-settings.ts";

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

/** 保存の作り物（失敗を選べる）。 */
function memoryStore(): MarkStore & {
  rows: Map<string, ClientMark>;
  failPut: (from: number) => void;
  failAll: boolean;
  failRemove: boolean;
  puts: number;
} {
  const rows = new Map<string, ClientMark>();
  let failFrom = Number.POSITIVE_INFINITY;
  const store = {
    rows,
    puts: 0,
    failAll: false,
    failRemove: false,
    failPut: (from: number) => {
      failFrom = from;
    },
    all: (accountId: string) =>
      store.failAll
        ? Promise.reject(new Error("read"))
        : Promise.resolve(
            [...rows.values()]
              .filter((row) => row.accountId === accountId)
              .map((row) => structuredClone(row)),
          ),
    put: (mark: ClientMark) => {
      store.puts += 1;
      if (store.puts >= failFrom) return Promise.reject(new Error("write"));
      rows.set(mark.key, structuredClone(mark));
      return Promise.resolve();
    },
    remove: (key: string) => {
      if (store.failRemove) return Promise.reject(new Error("remove"));
      rows.delete(key);
      return Promise.resolve();
    },
  };
  return store;
}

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

function settingsWith(log: PermissionLog): ClientSettings {
  return { api: {} as ClientSettings["api"], log, accountId: ACCOUNT, signerKey: "cc".repeat(32) };
}

let store: ReturnType<typeof memoryStore>;
beforeEach(() => {
  resetOnceTable();
  store = memoryStore();
  useMarkStore(store);
});
afterEach(() => {
  useMarkStore();
  vi.restoreAllMocks();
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

describe("log の包み（書く順と、保存の失敗。4.4 の 28）", () => {
  test("H を書き終えてから送り、応答も書く。arm の前は、そのまま通す", async () => {
    const order: string[] = [];
    const inner = fakeLog(
      [
        { result: "appended", seq: 11 },
        { result: "appended", seq: 11 },
      ],
      (): PermissionSnapshot | null => snapshot(H),
    );
    const original = inner.appendDecision.bind(inner);
    inner.appendDecision = (after, decision) => {
      order.push(`send:${store.rows.size}`);
      return original(after, decision);
    };
    const marked = markedLog(inner, ACCOUNT);
    await marked.log.appendDecision(snapshot(H), block);
    expect(store.puts).toBe(0);
    marked.arm();
    await marked.log.appendDecision(snapshot(H), { ...block, operationId: "op-2" });
    // 送る前に印が一つ（H）、応答の後に二回目の書き込み（着いた）。
    expect(order).toEqual(["send:0", "send:1"]);
    expect(store.rows.get(`${ACCOUNT}:${CLIENT}:op-2`)?.attempts).toEqual([
      { seq: 10, hash: H.hash, reply: "landed" },
    ]);
    await settleTouched(marked, ACCOUNT);
    expect(store.rows.size).toBe(0);
  });

  test("(a) 最初の試みの H を書けない: 送らず MarkUnwritable(first)", async () => {
    const inner = fakeLog([], (): PermissionSnapshot | null => snapshot(H));
    store.failPut(1);
    const marked = markedLog(inner, ACCOUNT);
    marked.arm();
    const failure = await marked.log
      .appendDecision(snapshot(H), block)
      .catch((cause: unknown) => cause);
    expect(failure).toBeInstanceOf(MarkUnwritable);
    expect((failure as MarkUnwritable).first).toBe(true);
    expect(inner.sent).toEqual([]);
  });

  test("(b) 1 回目が応答なしで、送り直し（2 回目）の H だけ書けない: 2 回目は送らず、1 回目の印を残す", async () => {
    const inner = fakeLog(
      [{ result: "unavailable", reason: "transport" }],
      (): PermissionSnapshot | null => snapshot(H),
    );
    const marked = markedLog(inner, ACCOUNT);
    marked.arm();
    await marked.log.appendDecision(snapshot(H), block);
    store.failPut(store.puts + 1);
    const failure = await marked.log
      .appendDecision(snapshot(H), block)
      .catch((cause: unknown) => cause);
    expect(failure).toBeInstanceOf(MarkUnwritable);
    expect((failure as MarkUnwritable).first).toBe(false);
    expect(inner.sent).toHaveLength(1);
    expect(store.rows.get(`${ACCOUNT}:${CLIENT}:op-1`)?.attempts).toEqual([
      { seq: 10, hash: H.hash },
    ]);
    await settleTouched(marked, ACCOUNT);
    expect(store.rows.size).toBe(1);
  });

  test("(c) 応答の後に応答を書けない: 印の試みは「応答なし」のまま残り、別の文書は「確かめる」で決める", async () => {
    const inner = fakeLog([{ result: "appended", seq: 11 }], (): PermissionSnapshot | null =>
      snapshot(H),
    );
    const marked = markedLog(inner, ACCOUNT);
    marked.arm();
    store.failPut(2);
    const reply = await marked.log.appendDecision(snapshot(H), block);
    expect(reply.result).toBe("appended");
    expect(store.rows.get(`${ACCOUNT}:${CLIENT}:op-1`)?.attempts).toEqual([
      { seq: 10, hash: H.hash },
    ]);
    // 別の文書: 保存した印だけを読み、検証済みのログ（H の後続がこの記録）で決める。
    resetOnceTable();
    const after = snapshot({ seq: 11, hash: "0b".repeat(32) }, { record: block, parent: H.hash });
    const result = await recheckMarks(settingsWith(fakeLog([], () => after)), CLIENT);
    expect(result.settled).toEqual(["recorded"]);
  });

  test("(e) 印を外す書き込みに失敗: 印は残り、門は閉じたまま", async () => {
    await store.put({
      key: "k",
      accountId: ACCOUNT,
      client: CLIENT,
      operationId: "op-1",
      decision: block,
      attempts: [{ seq: 10, hash: H.hash, reply: "refused" }],
    });
    store.failRemove = true;
    const result = await recheckMarks(
      settingsWith(fakeLog([], (): PermissionSnapshot | null => snapshot(H))),
      CLIENT,
    );
    expect(result.settled).toEqual([]);
    expect(result.pending).toHaveLength(1);
    await expect(checkOnce(ACCOUNT, CLIENT, () => false)).rejects.toMatchObject({
      reason: "pending",
    });
  });
});

describe("門（2.3 の 1・2）", () => {
  test("同じ文書の表: 走っている間は running、終わると完了の数が進む", async () => {
    const key = targetKey(ACCOUNT, CLIENT);
    expect(beginOnce(key)).toBe(true);
    await expect(checkOnce(ACCOUNT, CLIENT, () => false)).rejects.toMatchObject({
      reason: "running",
    });
    expect(beginOnce(key)).toBe(false);
    endOnce(key);
    expect(completions(key)).toBe(1);
    await expect(checkOnce(ACCOUNT, CLIENT, () => true)).rejects.toMatchObject({ reason: "stale" });
    await expect(checkOnce(ACCOUNT, CLIENT, () => false)).resolves.toBeUndefined();
  });

  test("(d) 印を読めない: そのアカウントのどの対象も止める", async () => {
    store.failAll = true;
    await expect(checkOnce(ACCOUNT, CLIENT, () => false)).rejects.toMatchObject({
      reason: "unreadable",
    });
    await expect(checkOnce(ACCOUNT, "ef".repeat(32), () => false)).rejects.toBeInstanceOf(
      OnceRefused,
    );
  });

  test("(f) 一度読んだ印は、「確かめる」の前に押しても門が止める（写しで照合）", async () => {
    await store.put({
      key: "k",
      accountId: ACCOUNT,
      client: CLIENT,
      operationId: "op-1",
      decision: block,
      attempts: [{ seq: 10, hash: H.hash }],
    });
    await readMarks(ACCOUNT);
    await expect(checkOnce(ACCOUNT, CLIENT, () => false)).rejects.toMatchObject({
      reason: "pending",
    });
  });

  test("onceRun: 門を通したら印を書く包みを渡し、終わりで印を片付けて完了の数を進める", async () => {
    const inner = fakeLog(
      [{ result: "unavailable", reason: "transport" }],
      (): PermissionSnapshot | null => snapshot(H),
    );
    const run = onceRun(settingsWith(inner), CLIENT, () => false);
    await run.begin();
    await run.settings.log.appendDecision(snapshot(H), block);
    await run.finish();
    expect(completions(targetKey(ACCOUNT, CLIENT))).toBe(1);
    // 応答の無い試みが残るので、印は外さない。次の (C) は送らない。
    expect(store.rows.size).toBe(1);
    await expect(onceRun(settingsWith(inner), CLIENT, () => false).begin()).rejects.toMatchObject({
      reason: "pending",
    });
  });
});

/** その対象の印を一つ置く（試みの列を選ぶ）。 */
async function pendingMark(attempts: ClientMark["attempts"]): Promise<void> {
  await store.put({
    key: `${ACCOUNT}:${CLIENT}:op-1`,
    accountId: ACCOUNT,
    client: CLIENT,
    operationId: "op-1",
    decision: block,
    attempts,
  });
}

describe("「確かめる」と「前の操作を続ける」（4.4 の 26・29・30）", () => {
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
    ["ログを読めない", (): PermissionSnapshot | null => null, [], 1],
  ] as const)("%s", async (_name, head, settled, left) => {
    await pendingMark([{ seq: 10, hash: H.hash }]);
    const result = await recheckMarks(settingsWith(fakeLog([], head)), CLIENT);
    expect(result.settled).toEqual(settled);
    expect(result.pending).toHaveLength(left);
    expect(store.rows.size).toBe(left);
  });

  test("29: 着かなかった応答の試みと、応答の無い試み → 結果不明。送り直しが同じ記録の tag_taken → 記録済み", async () => {
    await pendingMark([
      { seq: 9, hash: "09".repeat(32), reply: "refused" },
      { seq: 10, hash: H.hash },
    ]);
    const gone = await recheckMarks(
      settingsWith(
        fakeLog([], (): PermissionSnapshot | null => snapshot({ seq: 12, hash: "0c".repeat(32) })),
      ),
      CLIENT,
    );
    expect(gone.settled).toEqual(["unknown"]);
    await pendingMark([{ seq: 10, hash: H.hash }]);
    const [view] = (
      await recheckMarks(
        settingsWith(fakeLog([], (): PermissionSnapshot | null => snapshot(H))),
        CLIENT,
      )
    ).pending;
    expect(view?.resend).toBeDefined();
    const inner = fakeLog(
      [
        {
          result: "tag_taken",
          seq: 11,
          collision: { kind: "record", record: block, matchedTags: [] },
        },
      ],
      (): PermissionSnapshot | null => snapshot(H),
    );
    const after = await resendMark(settingsWith(inner), view as NonNullable<typeof view>);
    expect(inner.sent).toEqual([H]);
    expect(after?.view.open).toBe(false);
    expect(after?.kept).toBe(false);
    expect(after?.view.outcome).toBe("recorded");
    expect(store.rows.size).toBe(0);
  });

  test("「前の操作を続ける」は、検証済みの head が H のときだけ送る", async () => {
    await pendingMark([{ seq: 10, hash: H.hash }]);
    const [stored] = [...store.rows.values()];
    const view = viewMark(required(stored), snapshot(H));
    const moved = fakeLog([], (): PermissionSnapshot | null =>
      snapshot({ seq: 12, hash: "0c".repeat(32) }),
    );
    expect(await resendMark(settingsWith(moved), view)).toBeUndefined();
    expect(moved.sent).toEqual([]);
  });
});

describe("直し 1（t319 の F1・F2）", () => {
  const logout: Restrict = {
    kind: "restrict",
    client: CLIENT,
    effect: { kind: "logout" },
    operationId: "logout-1",
  };
  const after = { seq: 12, hash: "0c".repeat(32) };

  async function logoutMark(attempts: ClientMark["attempts"]): Promise<void> {
    await store.put({
      key: `${ACCOUNT}:${CLIENT}:logout-1`,
      accountId: ACCOUNT,
      client: CLIENT,
      operationId: "logout-1",
      decision: logout,
      attempts,
    });
  }

  test("F1: 切断の印は、H の後続が別の記録でも「記録なし」と言わない（同じ ID の保存した切断が、印の外で後の位置に着き得る）", async () => {
    await logoutMark([{ seq: 10, hash: H.hash }]);
    const other = snapshot(after, { record: { ...block, operationId: "other" }, parent: H.hash });
    const result = await recheckMarks(settingsWith(fakeLog([], () => other)), CLIENT);
    expect(result.settled).toEqual(["unknown"]);
    expect(store.rows.size).toBe(0);
  });

  test("F1: 着かなかった応答を観測した切断の試みも、印の外の同じ ID の試みを否定できないので「結果不明」", async () => {
    await logoutMark([{ seq: 10, hash: H.hash, reply: "refused" }]);
    const result = await recheckMarks(settingsWith(fakeLog([], () => snapshot(after))), CLIENT);
    expect(result.settled).toEqual(["unknown"]);
  });

  test("F1: 検証済みの同じ記録を確かめられたときだけ「記録済み」", async () => {
    await logoutMark([{ seq: 10, hash: H.hash }]);
    const same = snapshot(after, { record: logout, parent: H.hash });
    const result = await recheckMarks(settingsWith(fakeLog([], () => same)), CLIENT);
    expect(result.settled).toEqual(["recorded"]);
  });

  test("F1: ブロックなど、印の外で同じ ID を送らない操作は、今のとおり「記録なし」を言える", async () => {
    await store.put({
      key: `${ACCOUNT}:${CLIENT}:op-1`,
      accountId: ACCOUNT,
      client: CLIENT,
      operationId: "op-1",
      decision: block,
      attempts: [{ seq: 10, hash: H.hash }],
    });
    const other = snapshot(after, { record: { ...block, operationId: "other" }, parent: H.hash });
    const result = await recheckMarks(settingsWith(fakeLog([], () => other)), CLIENT);
    expect(result.settled).toEqual(["not_recorded"]);
  });

  async function resendWith(fail: () => void): Promise<Awaited<ReturnType<typeof resendMark>>> {
    await store.put({
      key: `${ACCOUNT}:${CLIENT}:op-1`,
      accountId: ACCOUNT,
      client: CLIENT,
      operationId: "op-1",
      decision: block,
      attempts: [{ seq: 10, hash: H.hash }],
    });
    const [view] = (await recheckMarks(settingsWith(fakeLog([], () => snapshot(H))), CLIENT))
      .pending;
    fail();
    const inner = fakeLog([{ result: "appended", seq: 11 }], () => snapshot(H));
    return resendMark(settingsWith(inner), required(view));
  }

  test("F2: 再送の確定を観測した後に印を外せない → 記録の結果と、印が残ったことを別々に返す", async () => {
    const result = await resendWith(() => {
      store.failRemove = true;
    });
    expect(result?.view.outcome).toBe("recorded");
    expect(result?.kept).toBe(true);
    expect(store.rows.size).toBe(1);
  });

  test("F2: 再送の確定を観測した後に応答を書けない → 印は「応答なし」のまま残る", async () => {
    const result = await resendWith(() => {
      store.failPut(store.puts + 2);
    });
    expect(result?.view.outcome).toBe("recorded");
    expect(result?.kept).toBe(true);
    expect(store.rows.size).toBe(1);
  });

  test("F2: 外せたときは、印は残らない", async () => {
    const result = await resendWith(() => {});
    expect(result?.view.outcome).toBe("recorded");
    expect(result?.kept).toBe(false);
    expect(store.rows.size).toBe(0);
  });
});

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("missing");
  return value;
}
