/** 履歴の画面の試験で共有する部品（実際の読み取りの関数を通すため、アカウントは API とログの偽物だけを差し替える）。 */
export const id = (n: number): string => n.toString(16).padStart(64, "0");
export const cursor = (n: number): string => n.toString(16).padStart(80, "a");
export const NOW = 1_790_000_000;
export const SELF = id(0xa1);

export const fact = (seq: number, kind: string, extra: Record<string, unknown> = {}) => ({
  kind: "fact",
  seq,
  source_id: id(0x1000 + seq),
  event_kind: kind,
  occurred_at: NOW - seq * 60,
  actor: SELF,
  target: id(0xb0 + seq),
  ...extra,
});

export const feedPage = (entries: unknown[], endSeq: number) => ({
  entries,
  end_cursor: cursor(endSeq),
  end_seq: endSeq,
});

/** 端末の暗号化ログがすでに持つ事実（`security_event` の取り込み済み）。 */
export function heldEvent(seq: number, kind: string, occurredAt: number) {
  return [
    id(0x1000 + seq),
    {
      record: {
        kind: "security_event",
        source: { sourceId: id(0x1000 + seq), cursor: seq },
        event: { kind, actor: SELF, target: id(0xb1) },
        occurredAt,
      },
      originSeq: seq + 1,
      author: id(1),
      createdAt: occurredAt,
    },
  ] as const;
}

export function policy(audit: (readonly [string, unknown])[] = []) {
  return { audit: new Map(audit), gaps: [] };
}

export function job(n: number, mode: string, result: string, at: number, name = "Example Notes") {
  return {
    record: {
      kind: "job_history",
      jobId: id(n),
      executionFence: 1,
      responseEventId: id(0xe0 + n),
      jobDeadline: at + 60,
      client: id(0xc1),
      display: {
        appName: "x",
        method: "sign_event",
        eventKind: 7,
        clientMetadata: { name, host: null },
      },
      mode,
      result,
    },
    originSeq: n,
    author: id(1),
    createdAt: at,
    occurredAt: at,
    sessionApplied: false,
  };
}

export function shared(history: ReturnType<typeof job>[] = [], policyState: unknown = policy()) {
  return {
    pendingApprovals: new Map(),
    choices: new Map(),
    once: new Map(),
    historyCandidates: new Map<string, unknown>(),
    history: new Map(history.map((row) => [row.record.jobId, row])),
    policy: policyState,
  };
}

export interface Fixtures {
  app: Record<string, unknown>;
  page: { url: URL };
  pages: unknown[];
  requests: string[];
  /** 結果を尋ねたジョブと、サーバの答え（無ければ失敗）。 */
  asked: string[];
  outcomes: Map<string, unknown>;
  shared: unknown;
  /** true の間、サーバのフィードは通信に失敗する。 */
  offline: boolean;
  /** true の間、端末のログの読み取り（catch-up）が失敗する。 */
  catchUpFails: boolean;
  /** 設定すると、端末のログの読み取りの代わりに呼ばれる（遅延を制御する試験用）。 */
  catchUpHook: (() => Promise<unknown>) | undefined;
  catchUpCalls: number;
  clock?: () => number;
  feedHook?: () => Promise<unknown>;
}

function fakeApi(fixtures: Fixtures) {
  let index = 0;
  const api = {
    protocol: 2,
    now: () => fixtures.clock?.() ?? NOW,
    withSignal: () => api,
    request: (_method: string, target: string) => {
      const asked = /^\/v1\/jobs\/([0-9a-f]{64})\/outcome$/u.exec(target)?.[1];
      if (asked !== undefined) {
        fixtures.asked.push(asked);
        const outcome = fixtures.outcomes.get(asked);
        return outcome === undefined
          ? Promise.reject(new Error("no answer"))
          : Promise.resolve(outcome);
      }
      fixtures.requests.push(target);
      if (fixtures.offline) return Promise.reject(new Error("offline"));
      if (fixtures.feedHook !== undefined) return fixtures.feedHook();
      const value = fixtures.pages[Math.min(index, fixtures.pages.length - 1)];
      index += 1;
      return Promise.resolve(value);
    },
  };
  return api;
}

export function resetFixtures(fixtures: Fixtures): void {
  fixtures.requests = [];
  fixtures.asked = [];
  fixtures.outcomes = new Map();
  fixtures.pages = [feedPage([], 0)];
  fixtures.page.url = new URL("https://rime.example/history");
  fixtures.shared = shared();
  fixtures.offline = false;
  fixtures.catchUpFails = false;
  fixtures.catchUpHook = undefined;
  fixtures.catchUpCalls = 0;
  delete fixtures.clock;
  delete fixtures.feedHook;
  const api = fakeApi(fixtures);
  Object.assign(fixtures.app, {
    phase: "ready",
    list: {
      devices: [
        { device_key: id(0xb1), name: "仕事用の MacBook", kind: "browser", state: "active" },
      ],
    },
    account: {
      key: { publicKey: SELF },
      api,
      log: {
        catchUp: () => {
          fixtures.catchUpCalls += 1;
          if (fixtures.catchUpHook !== undefined) return fixtures.catchUpHook();
          return Promise.resolve(
            fixtures.catchUpFails
              ? { result: "unavailable" }
              : { result: "current", snapshot: { shared: fixtures.shared } },
          );
        },
      },
    },
  });
}
