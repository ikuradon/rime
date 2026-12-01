/* oxlint-disable eslint/max-lines-per-function, eslint/max-lines, import/max-dependencies -- each case walks a real server through one fixed scenario and records its counts */
// oxlint-disable vitest/no-conditional-in-test -- fault injection selects the HTTP step and the log record
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import {
  available,
  launchDeviceServer,
  requestUrl,
  type DeviceServer,
} from "../account/integration-support.ts";
import { ApiClient } from "../api/index.ts";
import type { LogDecision, PermissionLog } from "../sync/index.ts";
import { loadLogouts } from "./client-logout.ts";
import { loadPending } from "./client-pending.ts";
import {
  revokeRange,
  revokeScope,
  saveGrant,
  setSignKind,
  unblockClient,
} from "./client-permissions.ts";
import {
  approveClient,
  listClients,
  logoutClient,
  restrictClient,
  resumeApprovals,
  resumeLogouts,
  type ClientRow,
  type ClientSettings,
} from "./clients.ts";
import { sameDecision } from "./client-settings.ts";
import { connected } from "./clients-logout-test-support.ts";
import { FLOW_BASELINE, type FlowObserved } from "./client-regression-baseline.ts";
import { required, storage, stubStorage } from "./flow-support.ts";
import { shownAt } from "./session-support.ts";

/*
 * 退行なしの基準（docs/ui-s6-plan.md 4.6・5.2.1 の 2・5。UI-S6a）。
 *
 * main の `/clients` で今できる順を、本物の流れと実サーバで、操作と止まる位置ごとの固定したシナリオにして、main の値を
 * 記録する。S6a は流れの本体（4.1）を変えないので、ここで通る値が main の値。S6b はこの試験を変えずに通す。S6 で
 * 良くなる順だけ、期待を main の値以下に書き換え、その行に「S6 で減る」と書く（S6a の値はコメントに残す）。
 *
 * 照合する項目（`tally`）:
 * - appends: 追記の要求の数（`appendDecision` の呼び出し。種類と効果ごと。送り直し・behind も数える）。
 * - recorded: 異なる ID の確定（追記が appended か同じ記録の tag_taken で返った、異なる operationId の数）。
 * - ends: 終了の要求（`POST /v1/sessions/end`）の数と、その応答の状態。
 * - starts: 開始の要求（`POST /v1/sessions`）の数。
 * - 最終の状態（一覧の行）。関数の呼び出しの回数は、各試験が呼んだ数（コメント）。画面の文は Playwright の
 *   `e2e/clients-regression.spec.ts`。
 *
 * 二つの「文書」は、同じ保存（`localStorage` の代わり）と同じ Web Lock（`navigator.locks`）を共有し、通信だけを
 * 別にした設定で表す（今の結合試験と同じ）。
 */

beforeEach(stubStorage);
afterEach(() => {
  vi.unstubAllGlobals();
});

const peer = "12".repeat(32);
const v2Wide = {
  signKinds: [1, 6],
  legacyKindRanges: [{ from: 40_000, to: 50_000 }],
  crypto: [{ method: "nip44_encrypt" as const, peer }],
};
const range = { from: 40_000, to: 50_000 };
const v1Wide = {
  methods: ["get_public_key" as const, "sign_event" as const],
  kinds: [{ from: 1, to: 10 }],
};
const v1Kept = {
  methods: ["get_public_key" as const, "sign_event" as const],
  kinds: [{ from: 1, to: 5 }],
};

interface Seen {
  appends: { key: string; operationId: string | undefined; result: string }[];
  ends: { op: string | undefined; status: number | "error" }[];
  starts: { op: string | undefined; status: number | "error" }[];
  lists: { op: string | undefined; status: number | "error" }[];
}

type Step = "end" | "start" | "list";

/** 観測と注入: 通信の各段と追記を、試験が止められる・失わせられる。 */
interface Faults {
  /** その段の要求を、`release` まで送らない（送った時点の数は数える）。 */
  hold?: Step;
  /** その段の要求を、届かせない（通信の失敗）。`times` 回まで。 */
  drop?: { step: Step; times: number };
  /** その種類の追記を、`mode` で一回だけ、あいまいにする（unavailable を返す）。 */
  ambiguous?: { key: string; mode: "lost" | "unsent" };
  /** その種類の追記の前で、`release` まで止める（一回だけ）。 */
  holdAppend?: string;
}

function keyOf(decision: LogDecision): string {
  if (decision.kind === "restrict") return `restrict:${decision.effect.kind}`;
  if (decision.kind === "approve_session") return `approve_session:${decision.effect.kind}`;
  return decision.kind;
}

function operationOf(decision: LogDecision): string | undefined {
  return "operationId" in decision ? decision.operationId : undefined;
}

/**
 * 追記の応答の要約。`tag_taken` は、本物（`client-settings.ts` の `append`）と同じく `sameDecision` で同じ決定と
 * 証明できたときだけ `tag_taken:same`（確定に数える）。別の記録や、本文を確かめられない衝突は `tag_taken:other`。
 */
function resultOf(
  reply: Awaited<ReturnType<PermissionLog["appendDecision"]>>,
  decision: LogDecision,
): string {
  if (reply.result !== "tag_taken") return reply.result;
  return sameDecision(reply.collision, decision) ? "tag_taken:same" : "tag_taken:other";
}

function bodyOp(options?: RequestInit): string | undefined {
  try {
    const body = options?.body;
    if (!(body instanceof Uint8Array)) return undefined;
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the JSON body of a signed request
    return (JSON.parse(new TextDecoder().decode(body)) as { op_id?: string }).op_id;
  } catch {
    return undefined;
  }
}

/** 一つの「文書」: 同じ鍵・同じログ・同じ保存で、観測と注入のある通信と追記。 */
function tab(settings: ClientSettings, server: DeviceServer, faults: Faults = {}) {
  const seen: Seen = { appends: [], ends: [], starts: [], lists: [] };
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  let dropped = 0;
  let ambiguous = faults.ambiguous;
  let holdAppend = faults.holdAppend;
  const api = new ApiClient(
    settings.api.origin,
    settings.api.protocol,
    settings.api.signer,
    async (input, options) => {
      const path = new URL(requestUrl(input)).pathname;
      const post = options?.method === "POST";
      const step: Step | undefined =
        path === "/v1/sessions/end" && post
          ? "end"
          : path === "/v1/sessions"
            ? post
              ? "start"
              : "list"
            : undefined;
      if (step === undefined) return server.forward(input, options);
      const list = step === "end" ? seen.ends : step === "start" ? seen.starts : seen.lists;
      const entry: { op: string | undefined; status: number | "error" } = {
        op: bodyOp(options),
        status: "error",
      };
      list.push(entry);
      if (faults.hold === step) {
        entered.resolve();
        await gate.promise;
      }
      if (faults.drop?.step === step && dropped < faults.drop.times) {
        dropped += 1;
        throw new Error(`dropped ${step}`);
      }
      const response = await server.forward(input, options);
      entry.status = response.status;
      return response;
    },
    server.address,
  );
  const { log } = settings;
  const observed: PermissionLog = {
    ...log,
    catchUp: log.catchUp.bind(log),
    issueBunkerSecret: log.issueBunkerSecret.bind(log),
    rotateEpoch: log.rotateEpoch.bind(log),
    async appendDecision(after, decision) {
      const key = keyOf(decision);
      if (holdAppend === key) {
        holdAppend = undefined;
        entered.resolve();
        await gate.promise;
      }
      if (ambiguous?.key === key) {
        const { mode } = ambiguous;
        ambiguous = undefined;
        if (mode === "lost") {
          const reply = await log.appendDecision(after, decision);
          seen.appends.push({
            key,
            operationId: operationOf(decision),
            result: resultOf(reply, decision),
          });
        } else seen.appends.push({ key, operationId: operationOf(decision), result: "unsent" });
        return { result: "unavailable", reason: "transport" } as const;
      }
      const reply = await log.appendDecision(after, decision);
      seen.appends.push({
        key,
        operationId: operationOf(decision),
        result: resultOf(reply, decision),
      });
      return reply;
    },
  };
  return {
    settings: { ...settings, api, log: observed },
    seen,
    /** 止めた段に着いた。 */
    entered: entered.promise,
    release: () => {
      gate.resolve();
    },
  };
}

/** 照合する項目の要約（追記の要求・異なる ID の確定・終了と開始の要求）。 */
function tally(...seens: Seen[]) {
  const appends: Record<string, number> = {};
  const recorded: Record<string, Set<string>> = {};
  const ends: (number | "error")[] = [];
  const starts: (number | "error")[] = [];
  for (const seen of seens) {
    for (const { key, operationId, result } of seen.appends) {
      appends[key] = (appends[key] ?? 0) + 1;
      if (result === "appended" || result === "tag_taken:same")
        (recorded[key] ??= new Set()).add(operationId ?? "");
    }
    ends.push(...seen.ends.map(({ status }) => status));
    starts.push(...seen.starts.map(({ status }) => status));
  }
  return {
    appends,
    recorded: Object.fromEntries(Object.entries(recorded).map(([key, ids]) => [key, ids.size])),
    ends,
    starts,
  };
}

/**
 * その種類の追記と、終了の要求の operationId の等しさの関係（直し 1 の P2）。ID は現れた順に A・B・… と名付け、
 * 文書の順（呼び出しの順）に、追記ごとの「名前:応答」と、終了の要求ごとの「名前:状態」を並べる。ランダムな ID の
 * 値は入れない。たとえば `{ appends: ["A:unsent", "B:appended"], ends: ["B:200"] }` は、初回の追記が届かず、
 * 再試行が新しい ID で追記し、その ID で終了を要求したこと。
 */
function idPattern(key: string, ...seens: Seen[]): { appends: string[]; ends: string[] } {
  const names = new Map<string, string>();
  const name = (id: string | undefined): string => {
    const value = id ?? "?";
    if (!names.has(value)) names.set(value, String.fromCodePoint(65 + names.size));
    return names.get(value) ?? "?";
  };
  const appends: string[] = [];
  const ends: string[] = [];
  for (const seen of seens) {
    for (const entry of seen.appends)
      if (entry.key === key) appends.push(`${name(entry.operationId)}:${entry.result}`);
    for (const entry of seen.ends) ends.push(`${name(entry.op)}:${String(entry.status)}`);
  }
  return { appends, ends };
}

async function rowOf(settings: ClientSettings, client: string): Promise<ClientRow> {
  return required(
    (await listClients(settings)).find((row) => row.client === client),
    "client row",
  );
}

/** 最終の状態（一覧の行の、照合に使う部分）。 */
async function finalOf(settings: ClientSettings, client: string) {
  const row = await rowOf(settings, client);
  return {
    connected: row.connected,
    blocked: row.blocked,
    logoutPending: row.logoutPending,
    state: row.session?.state,
    generation: row.session?.generation,
    permissions: permissionsOf(row),
  };
}

/** 許可の要約（版 2: 種類・旧版の範囲・暗号の個別の許可の数。版 1: kind の範囲）。 */
function permissionsOf(row: ClientRow): string {
  const v2 = row.permissionsV2;
  if (v2 !== undefined)
    return [
      `kinds ${v2.signKinds.join(",")}`,
      `ranges ${(v2.legacyKindRanges ?? []).map(({ from, to }) => `${from}-${to}`).join(",")}`,
      `crypto ${v2.crypto.length}`,
    ].join(" · ");
  const v1 = row.permissions;
  if (v1 === undefined) return "none";
  return `methods ${v1.methods.length} · kinds ${v1.kinds.map(({ from, to }) => `${from}-${to}`).join(",")}`;
}

function nameOf(cause: unknown): string {
  return cause instanceof Error ? cause.constructor.name : typeof cause;
}

async function settledOf(work: Promise<unknown>): Promise<string> {
  try {
    const value = await work;
    return value === undefined ? "ok" : `ok:${typeof value === "string" ? value : "value"}`;
  } catch (cause) {
    const name =
      cause instanceof Error
        ? cause.constructor.name === "Error"
          ? `Error(${cause.message})`
          : cause.constructor.name
        : "unknown";
    const code =
      typeof cause === "object" && cause !== null && "code" in cause
        ? `:${String(cause.code)}`
        : "";
    const state =
      typeof cause === "object" && cause !== null && "state" in cause
        ? `:${String(cause.state)}`
        : "";
    return `${name}${code}${state}`;
  }
}

/** 版 2 で、範囲・暗号の個別の許可・kind 1 と 6 を持つ接続（ほかの操作の前提）。 */
async function wideShared(server: DeviceServer) {
  const { settings, client } = await connected(server, 2);
  const row = await rowOf(settings, client);
  await approveClient(
    settings,
    client,
    "reauthorize",
    v2Wide,
    shownAt(settings, row.session?.generation ?? 0),
    { permissions: required(row.permissionsV2, "shown"), connectionSeq: row.connectionSeq },
  );
  return { settings, client };
}

async function wideLegacy(server: DeviceServer) {
  const { settings, client } = await connected(server, 1);
  const row = await rowOf(settings, client);
  await approveClient(
    settings,
    client,
    "reauthorize",
    v1Wide,
    shownAt(settings, row.session?.generation ?? 0),
    { permissions: required(row.permissions, "shown"), connectionSeq: row.connectionSeq },
  );
  return { settings, client };
}

const shared = () => launchDeviceServer(1, undefined, { RIME_JOB_PROTOCOL: "shared" });
const legacy = () => launchDeviceServer(1);

async function withServer(
  launch: () => Promise<DeviceServer>,
  body: (server: DeviceServer) => Promise<void>,
): Promise<void> {
  const server = await launch();
  try {
    await body(server);
  } finally {
    await server.close();
  }
}

const TIMEOUT = 120_000;

/** 一つのシナリオの値（照合する項目。`client-regression-baseline.ts` の説明のとおり）。 */
type Observed = FlowObserved;

async function one(
  settings: ClientSettings,
  server: DeviceServer,
  client: string,
  work: (current: ClientSettings) => Promise<unknown>,
  faults: Faults = {},
): Promise<Observed> {
  const doc = tab(settings, server, faults);
  const result = await settledOf(work(doc.settings));
  return {
    calls: 1,
    results: [result],
    tally: tally(doc.seen),
    final: await finalOf(settings, client),
  };
}

const generationOf = async (settings: ClientSettings, client: string) =>
  (await rowOf(settings, client)).session?.generation ?? 0;

/**
 * 後の呼び出しが、終わるか、Web Lock の待ち行列に入るまで待つ（直し 1 の P3。時間では決めない）。待ち行列に入れば
 * true（前の呼び出しのロックを待つ）。止めた前の呼び出しのほかにロックの待ちが無いことを、先に確かめておく。
 */
async function waitsForLock(after: Promise<unknown>): Promise<boolean> {
  let done = false;
  void after.finally(() => {
    done = true;
  });
  /* oxlint-disable eslint/no-await-in-loop -- 観測の繰り返し */
  for (;;) {
    if (done) return false;
    if (((await navigator.locks.query()).pending ?? []).length > 0) return true;
    await new Promise((resolve) => {
      setTimeout(resolve, 5);
    });
  }
  /* oxlint-enable eslint/no-await-in-loop */
}

// ───── M1: 各操作を一回（完了まで） ─────

test.skipIf(!available)(
  "M1 shared: each operation once, to the end",
  () =>
    withServer(shared, async (server) => {
      const { settings, client } = await wideShared(server);
      const run = (work: (current: ClientSettings) => Promise<unknown>) =>
        one(settings, server, client, work);
      expect(await run(async (c) => setSignKind(c, await rowOf(c, client), 7, true))).toEqual(
        FLOW_BASELINE["M1 shared kind on"],
      );
      expect(await run(async (c) => setSignKind(c, await rowOf(c, client), 1, false))).toEqual(
        FLOW_BASELINE["M1 shared kind off"],
      );
      expect(await run((c) => revokeScope(c, client, { method: "nip44_encrypt", peer }))).toEqual(
        FLOW_BASELINE["M1 shared revoke scope"],
      );
      expect(await run(async (c) => revokeRange(c, await rowOf(c, client), range))).toEqual(
        FLOW_BASELINE["M1 shared revoke range"],
      );
      expect(
        await run(async (c) => restrictClient(c, client, "revoke", await generationOf(c, client))),
      ).toEqual(FLOW_BASELINE["M1 shared revoke all"]);
      expect(
        await run(async (c) => restrictClient(c, client, "block", await generationOf(c, client))),
      ).toEqual(FLOW_BASELINE["M1 shared block"]);
      expect(
        await run(async (c) => {
          const row = await rowOf(c, client);
          return unblockClient(
            c,
            client,
            { signKinds: [1], crypto: [] },
            {
              generation: row.session?.generation ?? 0,
              basis: row.startBasis,
            },
          );
        }),
      ).toEqual(FLOW_BASELINE["M1 shared unblock"]);
      expect(await run(async (c) => logoutClient(c, await rowOf(c, client)))).toEqual(
        FLOW_BASELINE["M1 shared logout"],
      );
    }),
  TIMEOUT,
);

test.skipIf(!available)(
  "M1 legacy: each operation once, to the end",
  () =>
    withServer(legacy, async (server) => {
      const { settings, client } = await wideLegacy(server);
      const run = (work: (current: ClientSettings) => Promise<unknown>) =>
        one(settings, server, client, work);
      expect(
        await run(async (c) =>
          saveGrant(c, await rowOf(c, client), { ...v1Wide, kinds: [{ from: 1, to: 20 }] }),
        ),
      ).toEqual(FLOW_BASELINE["M1 legacy widen"]);
      expect(await run(async (c) => saveGrant(c, await rowOf(c, client), v1Kept))).toEqual(
        FLOW_BASELINE["M1 legacy narrow"],
      );
      expect(
        await run(async (c) => restrictClient(c, client, "revoke", await generationOf(c, client))),
      ).toEqual(FLOW_BASELINE["M1 legacy revoke all"]);
      expect(
        await run(async (c) => restrictClient(c, client, "block", await generationOf(c, client))),
      ).toEqual(FLOW_BASELINE["M1 legacy block"]);
    }),
  TIMEOUT,
);

// ───── M3: 前の呼び出しが止まったまま、同じ文書で同じ対象に同じ操作（別のルートへ移って戻った後の押下） ─────

/**
 * 前の呼び出し（旧ルートの部品の送信）を `faults` の段で止め、同じ文書の新しい呼び出しを、同じ表示の行から送る。
 * 新しい呼び出しが前の呼び出しを待つ（流れのロック）かは、Web Lock の待ち行列で観測する（`waitsForLock`）。
 */
async function overlapped(
  settings: ClientSettings,
  server: DeviceServer,
  client: string,
  faults: Faults,
  work: (current: ClientSettings) => Promise<unknown>,
  key?: string,
): Promise<Observed> {
  const first = tab(settings, server, faults);
  const before = settledOf(work(first.settings));
  await first.entered;
  expect((await navigator.locks.query()).pending ?? []).toEqual([]);
  const second = tab(settings, server);
  const after = settledOf(work(second.settings));
  const waited = await waitsForLock(after);
  first.release();
  const results = [await before, await after];
  return {
    calls: 2,
    results,
    tally: tally(first.seen, second.seen),
    ...(key === undefined ? {} : { ids: idPattern(key, first.seen, second.seen) }),
    final: await finalOf(settings, client),
    extra: { secondWaitedForFirst: waited },
  };
}

/** M3 の各順の、主な記録の種類（ID の関係を見る記録）。 */
const KEYS: [string, string][] = [
  ["M3 block", "restrict:block"],
  ["M3 revoke all", "restrict:revoke"],
  ["M3 logout", "restrict:logout"],
  ["M3 revoke range", "restrict:revoke"],
  ["M3 kind on", "approve_session:reauthorize"],
];

test.skipIf(!available)(
  "M3 shared: the same operation again while the first call is still held",
  async () => {
    const cases: [
      string,
      Faults,
      (
        client: string,
        settings: ClientSettings,
      ) => Promise<(c: ClientSettings) => Promise<unknown>>,
    ][] = [
      [
        "M3 block, first held before the end request",
        { hold: "end" },
        async (client, settings) => {
          const generation = await generationOf(settings, client);
          return (c) => restrictClient(c, client, "block", generation);
        },
      ],
      [
        "M3 block, first held before its append",
        { holdAppend: "restrict:block" },
        async (client, settings) => {
          const generation = await generationOf(settings, client);
          return (c) => restrictClient(c, client, "block", generation);
        },
      ],
      [
        "M3 revoke all, first held before its append",
        { holdAppend: "restrict:revoke" },
        async (client, settings) => {
          const generation = await generationOf(settings, client);
          return (c) => restrictClient(c, client, "revoke", generation);
        },
      ],
      [
        "M3 logout, first held before the end request",
        { hold: "end" },
        async (client, settings) => {
          const row = await rowOf(settings, client);
          return (c) => logoutClient(c, row);
        },
      ],
      [
        "M3 revoke range, first held before its revoke append",
        { holdAppend: "restrict:revoke" },
        async (client, settings) => {
          const row = await rowOf(settings, client);
          return (c) => revokeRange(c, row, range);
        },
      ],
      [
        "M3 kind on, first held before the start request",
        { hold: "start" },
        async (client, settings) => {
          const row = await rowOf(settings, client);
          return (c) => setSignKind(c, row, 7, true);
        },
      ],
    ];
    if (!available) return;
    /* oxlint-disable eslint/no-await-in-loop -- one server per case, in order */
    for (const [label, faults, prepare] of cases)
      await withServer(shared, async (server) => {
        const { settings, client } = await wideShared(server);
        expect(
          await overlapped(
            settings,
            server,
            client,
            faults,
            await prepare(client, settings),
            KEYS.find(([prefix]) => label.startsWith(prefix))?.[1],
          ),
        ).toEqual(FLOW_BASELINE[label]);
      });
    /* oxlint-enable eslint/no-await-in-loop */
  },
  TIMEOUT * 3,
);

// ───── M5・M6: 追記の応答の前に止まる（文書の終わり・unavailable）→ 同じ対象に同じ操作 ─────

/**
 * 前の呼び出しの追記を、届いて確定したが応答を失う（lost）か、届かない（unsent）かで、結果不明（unavailable）にする。
 * そのあと、開き直した文書（M5）・同じ文書で一覧を読み直した後（M6）と同じく、取り直した行から同じ操作を送る。
 * 流れの側では、どちらも「一覧を読み直して、同じ操作をもう一度」の同じ順になる。
 */
async function afterUnknown(
  settings: ClientSettings,
  server: DeviceServer,
  client: string,
  ambiguous: NonNullable<Faults["ambiguous"]>,
  work: (current: ClientSettings, row: ClientRow) => Promise<unknown>,
  between?: () => void,
): Promise<Observed> {
  const first = tab(settings, server, { ambiguous });
  const before = await settledOf(work(first.settings, await rowOf(settings, client)));
  const saved = loadLogouts(settings).length;
  between?.();
  const second = tab(settings, server);
  const after = await settledOf(work(second.settings, await rowOf(settings, client)));
  const { key } = ambiguous;
  return {
    calls: 2,
    results: [before, after],
    tally: tally(first.seen, second.seen),
    ids: idPattern(key, first.seen, second.seen),
    final: await finalOf(settings, client),
    extra: { savedLogoutsBetween: saved, savedLogoutsAfter: loadLogouts(settings).length },
  };
}

const block = (c: ClientSettings, row: ClientRow) =>
  restrictClient(c, row.client, "block", row.session?.generation ?? 0);
const revoke = (c: ClientSettings, row: ClientRow) =>
  restrictClient(c, row.client, "revoke", row.session?.generation ?? 0);
const logout = (c: ClientSettings, row: ClientRow) => logoutClient(c, row);

function dropSavedLogouts(): void {
  for (const key of storage.keys()) if (key.startsWith("rime.pending-logout:")) storage.delete(key);
}

test.skipIf(!available)(
  "M5/M6 shared: the same operation again after an unknown append",
  async () => {
    const cases: [
      string,
      NonNullable<Faults["ambiguous"]>,
      (c: ClientSettings, row: ClientRow) => Promise<unknown>,
      (() => void)?,
    ][] = [
      ["M5 block, append landed and reply lost", { key: "restrict:block", mode: "lost" }, block],
      ["M5 block, append never sent", { key: "restrict:block", mode: "unsent" }, block],
      [
        "M5 revoke all, append landed and reply lost",
        { key: "restrict:revoke", mode: "lost" },
        revoke,
      ],
      ["M5 revoke all, append never sent", { key: "restrict:revoke", mode: "unsent" }, revoke],
      // 5.2.1 の 1: 「切断を再試行する」は、保存した切断があれば同じ ID で続ける。
      [
        "M9 retry logout, append never sent, saved copy kept",
        { key: "restrict:logout", mode: "unsent" },
        logout,
      ],
      [
        "M9 retry logout, append landed and reply lost, saved copy kept",
        { key: "restrict:logout", mode: "lost" },
        logout,
      ],
      // 5.2.1 の 1: 押した時点で保存の写しが消えていたら、新しい ID を作る。
      [
        "M9 retry logout, append never sent, saved copy gone",
        { key: "restrict:logout", mode: "unsent" },
        logout,
        dropSavedLogouts,
      ],
      [
        "M9 retry logout, append landed and reply lost, saved copy gone",
        { key: "restrict:logout", mode: "lost" },
        logout,
        dropSavedLogouts,
      ],
      [
        "M5 revoke range, revoke append landed and reply lost",
        { key: "restrict:revoke", mode: "lost" },
        (c, row) => revokeRange(c, row, range),
      ],
      [
        "M5 revoke range, revoke append never sent",
        { key: "restrict:revoke", mode: "unsent" },
        (c, row) => revokeRange(c, row, range),
      ],
      [
        "M5 kind on, provisional append landed and reply lost",
        { key: "approve_session:reauthorize", mode: "lost" },
        (c, row) => setSignKind(c, row, 7, true),
      ],
      [
        "M5 kind on, provisional append never sent",
        { key: "approve_session:reauthorize", mode: "unsent" },
        (c, row) => setSignKind(c, row, 7, true),
      ],
    ];
    if (!available) return;
    /* oxlint-disable eslint/no-await-in-loop -- one server per case, in order */
    for (const [label, ambiguous, work, between] of cases)
      await withServer(shared, async (server) => {
        stubStorage();
        const { settings, client } = await wideShared(server);
        expect(await afterUnknown(settings, server, client, ambiguous, work, between)).toEqual(
          FLOW_BASELINE[label],
        );
      });
    /* oxlint-enable eslint/no-await-in-loop */
  },
  TIMEOUT * 4,
);

test.skipIf(!available)(
  "M5 shared: unblock again after its provisional append was lost",
  () =>
    withServer(shared, async (server) => {
      const { settings, client } = await wideShared(server);
      await restrictClient(settings, client, "block", await generationOf(settings, client));
      expect(
        await afterUnknown(
          settings,
          server,
          client,
          { key: "approve_session:unblock", mode: "lost" },
          (c, row) =>
            unblockClient(
              c,
              client,
              { signKinds: [1], crypto: [] },
              {
                generation: row.session?.generation ?? 0,
                basis: row.startBasis,
              },
            ),
        ),
      ).toEqual(FLOW_BASELINE["M5 unblock, provisional append landed and reply lost"]);
    }),
  TIMEOUT,
);

// ───── M7・M8: 保存した承認し直し・単段の操作の再開（承認し直しの確定に限る） ─────

/** その呼び出しの開始の要求をどれも届かせず（流れの中の送り直しも）、写しを保存に残す（N2 の paused・単段の未確定）。 */
async function savedApproval(
  settings: ClientSettings,
  server: DeviceServer,
  work: (current: ClientSettings) => Promise<unknown>,
) {
  const first = tab(settings, server, { drop: { step: "start", times: Number.POSITIVE_INFINITY } });
  const result = await settledOf(work(first.settings));
  return { first, result, saved: loadPending(settings).length };
}

test.skipIf(!available)(
  "M7/M8 shared: a saved re-approval resumed once, and by two documents at the same time",
  async () => {
    const cases: [
      string,
      (
        client: string,
        settings: ClientSettings,
      ) => Promise<(c: ClientSettings) => Promise<unknown>>,
      boolean,
    ][] = [
      [
        "revoke range",
        async (client, settings) => {
          const row = await rowOf(settings, client);
          return (c) => revokeRange(c, row, range);
        },
        false,
      ],
      [
        "kind on",
        async (client, settings) => {
          const row = await rowOf(settings, client);
          return (c) => setSignKind(c, row, 7, true);
        },
        false,
      ],
      [
        "unblock",
        async (client, settings) => {
          await restrictClient(settings, client, "block", await generationOf(settings, client));
          const row = await rowOf(settings, client);
          return (c) =>
            unblockClient(
              c,
              client,
              { signKinds: [1], crypto: [] },
              {
                generation: row.session?.generation ?? 0,
                basis: row.startBasis,
              },
            );
        },
        true,
      ],
    ];
    if (!available) return;
    /* oxlint-disable eslint/no-await-in-loop -- one server per case, in order */
    for (const [name, prepare] of cases) {
      for (const documents of [1, 2] as const)
        await withServer(shared, async (server) => {
          stubStorage();
          const { settings, client } = await wideShared(server);
          const work = await prepare(client, settings);
          const { first, result, saved } = await savedApproval(settings, server, work);
          const docs = Array.from({ length: documents }, () => tab(settings, server));
          const settled: string[] = [];
          const resumed = await Promise.all(
            docs.map((doc) =>
              resumeApprovals(doc.settings, (_op, failure) => {
                settled.push(failure === undefined ? "ok" : nameOf(failure));
              }).catch((cause: unknown) => nameOf(cause)),
            ),
          );
          expect({
            calls: 1 + documents,
            results: [result, ...resumed.map(String)],
            tally: tally(first.seen, ...docs.map((doc) => doc.seen)),
            final: await finalOf(settings, client),
            extra: {
              savedBefore: saved,
              savedAfter: loadPending(settings).length,
              settled: settled.toSorted(),
            },
          }).toEqual(
            FLOW_BASELINE[
              `${documents === 1 ? "M7" : "M8"} ${name}, start request dropped, resumed${documents === 1 ? "" : " by two documents"}`
            ],
          );
        });
    }
    /* oxlint-enable eslint/no-await-in-loop */
  },
  TIMEOUT * 4,
);

// ───── M9: 保存した切断の再開 ─────

test.skipIf(!available)(
  "M9 shared: a saved logout resumed once, and by two documents at the same time",
  async () => {
    if (!available) return;
    /* oxlint-disable eslint/no-await-in-loop -- one server per case, in order */
    for (const documents of [1, 2] as const)
      await withServer(shared, async (server) => {
        stubStorage();
        const { settings, client } = await wideShared(server);
        const first = tab(settings, server, { drop: { step: "end", times: 1 } });
        const result = await settledOf(logoutClient(first.settings, await rowOf(settings, client)));
        const saved = loadLogouts(settings).length;
        const docs = Array.from({ length: documents }, () => tab(settings, server));
        const resumed = await Promise.all(docs.map((doc) => resumeLogouts(doc.settings)));
        expect({
          calls: 1 + documents,
          results: [result, ...resumed.flat().map((entry) => entry.status)],
          tally: tally(first.seen, ...docs.map((doc) => doc.seen)),
          ids: idPattern("restrict:logout", first.seen, ...docs.map((doc) => doc.seen)),
          final: await finalOf(settings, client),
          extra: { savedBefore: saved, savedAfter: loadLogouts(settings).length },
        }).toEqual(
          FLOW_BASELINE[
            `M9 logout, end request dropped, resumed${documents === 1 ? "" : " by two documents"}`
          ],
        );
      });
    /* oxlint-enable eslint/no-await-in-loop */
  },
  TIMEOUT * 2,
);

// ───── M10・M11: 別の文書の再開の間に、古い一覧のまま新しい操作 ─────

test.skipIf(!available)(
  "M10 shared: a document resumes a saved re-approval while another revokes everything from an old list",
  () =>
    withServer(shared, async (server) => {
      const { settings, client } = await wideShared(server);
      const shown = await rowOf(settings, client);
      const { first, result, saved } = await savedApproval(settings, server, (c) =>
        revokeRange(c, shown, range),
      );
      // 古い一覧（再開の前に読んだ行）。
      const old = await rowOf(settings, client);
      const a = tab(settings, server, { hold: "start" });
      const settled: string[] = [];
      const resuming = resumeApprovals(a.settings, (_op, failure) => {
        settled.push(failure === undefined ? "ok" : nameOf(failure));
      });
      await a.entered;
      const b = tab(settings, server);
      const revoked = await settledOf(
        restrictClient(b.settings, client, "revoke", old.session?.generation ?? 0),
      );
      a.release();
      const resumed = await settledOf(resuming);
      expect({
        calls: 3,
        results: [result, resumed, revoked],
        tally: tally(first.seen, a.seen, b.seen),
        final: await finalOf(settings, client),
        extra: {
          savedBefore: saved,
          savedAfter: loadPending(settings).length,
          settled,
          documentB: tally(b.seen),
        },
      }).toEqual(
        FLOW_BASELINE["M10 resume re-approval, other document revokes all from an old list"],
      );
    }),
  TIMEOUT,
);

test.skipIf(!available)(
  "M11 shared: a document resumes a saved logout while another blocks from an old list",
  () =>
    withServer(shared, async (server) => {
      const { settings, client } = await wideShared(server);
      const first = tab(settings, server, { drop: { step: "end", times: 1 } });
      const result = await settledOf(logoutClient(first.settings, await rowOf(settings, client)));
      const old = await rowOf(settings, client);
      const a = tab(settings, server, { hold: "end" });
      const resuming = resumeLogouts(a.settings);
      await a.entered;
      const b = tab(settings, server);
      const blocked = await settledOf(
        restrictClient(b.settings, client, "block", old.session?.generation ?? 0),
      );
      a.release();
      const resumed = (await resuming).map((entry) =>
        entry.status === "failed" ? `failed:${nameOf(entry.cause)}` : entry.status,
      );
      expect({
        calls: 3,
        results: [result, ...resumed, blocked],
        tally: tally(first.seen, a.seen, b.seen),
        final: await finalOf(settings, client),
        extra: { savedAfter: loadLogouts(settings).length, documentB: tally(b.seen) },
      }).toEqual(FLOW_BASELINE["M11 resume logout, other document blocks from an old list"]);
    }),
  TIMEOUT,
);

// ───── M12・M13: 一覧の取得の失敗・保存を読めない間の操作 ─────

test.skipIf(!available)(
  "M12 shared: an operation after the list could not be read",
  () =>
    withServer(shared, async (server) => {
      const { settings, client } = await wideShared(server);
      const old = await rowOf(settings, client);
      const doc = tab(settings, server, { drop: { step: "list", times: 1 } });
      const listed = await settledOf(listClients(doc.settings));
      const blocked = await settledOf(
        restrictClient(doc.settings, client, "block", old.session?.generation ?? 0),
      );
      expect({
        calls: 2,
        results: [listed, blocked],
        tally: tally(doc.seen),
        final: await finalOf(settings, client),
      }).toEqual(FLOW_BASELINE["M12 block from the last list after a failed list"]);
    }),
  TIMEOUT,
);

function unreadableStorage(): never {
  throw new Error("storage unreadable");
}

/** 読めない保存（`STORAGE_UNREADABLE` の状況）。 */
function unreadable(): NonNullable<ClientSettings["pending"]> {
  const fail = unreadableStorage;
  return {
    getItem: fail,
    key: fail,
    get length(): number {
      return fail();
    },
    setItem: fail,
    removeItem: fail,
  };
}

test.skipIf(!available)(
  "M13 shared: resume and operations while the storage cannot be read",
  () =>
    withServer(shared, async (server) => {
      const { settings, client } = await wideShared(server);
      const doc = tab({ ...settings, pending: unreadable() }, server);
      // 保存を読む関数は同期で投げることがある（画面は try の中で呼ぶ）。どちらも失敗として数える。
      const resumed = await settledOf(Promise.resolve().then(() => resumeApprovals(doc.settings)));
      const logouts = await settledOf(Promise.resolve().then(() => resumeLogouts(doc.settings)));
      const revoked = await settledOf(
        restrictClient(doc.settings, client, "revoke", await generationOf(settings, client)),
      );
      const row = await rowOf(settings, client);
      const loggedOut = await settledOf(
        Promise.resolve().then(() => logoutClient(doc.settings, row)),
      );
      expect({
        calls: 4,
        results: [resumed, logouts, revoked, loggedOut],
        tally: tally(doc.seen),
        final: await finalOf(settings, client),
      }).toEqual(FLOW_BASELINE["M13 resume, revoke all and logout with unreadable storage"]);
    }),
  TIMEOUT,
);
