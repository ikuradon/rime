/* oxlint-disable typescript/no-unsafe-type-assertion, eslint/max-lines-per-function, eslint/max-lines, import/max-dependencies -- 試験用のビルドだけの、作り物の接続アプリの処理 */
/**
 * 接続アプリのページ（`/clients`）の本物の入口の試験（docs/ui-s6-plan.md 4.3・4.6）で使う、作り物の権限の処理。
 * `VITE_RIME_UI_HARNESS=1` のビルドだけに入る。サーバ・権限ログ・rime-wasm は使わない。
 *
 * - 一覧は作り物の「サーバ」の行（接続中・ブロック中。`savedLogout` のときだけ、保存した切断を持つ「切断の途中」の行）。
 *   操作が成功すると、その行を変える。
 * - 保存した承認し直し（`savedApprovals` の `narrowing`＝接続中の行の 2 段の縮小）・単段の解除（`single`＝ブロック中の
 *   行）と保存した切断を、起動の前に置ける。保存からの再開（`resumeApprovals`・`resumeLogouts`）は、保存にある操作を
 *   一件ずつ、今の決まり方（`settle`・`logoutResume`）で進め、その operationId を記録する。`holdResume` で、起動の
 *   再開を `release` まで止める。
 * - 操作の関数はどれも呼び出しを数え、引数の要約（アプリの鍵の先頭 8 桁と効果）を記録する（秘密は入れない）。
 * - 試験が `clients.hold(name)` を呼ぶと、その関数の次からの呼び出しは `clients.release(outcome)` まで終わらない。
 *   `clients.next(name, outcome)` は、次の一回だけを（保持せずに）、その結果で終える。結果の型は本物（`NarrowedOnly`・
 *   `SingleUnsettled`・`CancelPending`・`ProvisionalUnknown`・`LogoutStopped`。ページが `instanceof` で分けるため）。
 * - 承認し直し・単段の操作の手元の写し（作り物の operationId）は、`clients.settle(phase)` まで、続けても今の様子のまま。
 * - 切断は、本物と同じく、保存した切断があれば同じ ID で続け、無ければ新しい ID を作る（`clients.dropSavedLogout()`
 *   で保存を消せる）。ID は作り物の連番で、試験が「同じ ID か」を読む。新しい ID の分岐だけ、ページの門（`fresh`）を
 *   通す（docs/ui-s6-plan.md 5.2.1 の 1・4）。保存が無く、行が `known` でなければ conflict（本物の `client-logout.ts`）。
 * - ブロック・すべての許可の取り消し・切断は、作り物の権限ログ（`log`）に、渡された `settings.log` を通して追記する
 *   （UI-S6b、L121 の N1）。ページの (C) は `log` を包んで結果不明の印（IndexedDB）を書くので、印のある状態を作れる。
 *   保持（`hold`）は、印の H を書いた後の追記の応答で止まる。結果 `append-unknown` は応答を返さない（着かない）、
 *   `append-landed-unknown` は着いたが応答を返さない。`clients.logState(…)` で、検証済みのログの head と後続を変える。
 *
 * 文書ごとに一つ（再読み込みで初めからになる）。同じ文書の中でルートを移っても残る（アプリの状態と同じ）。
 */
import type { ClientSession, SyncHead } from "@rime/api-types";
import { ApiFailure } from "../../lib/api/index.ts";
import type {
  AppendResult,
  LogDecision,
  LogRecord,
  PermissionLog,
  PermissionSnapshot,
} from "../../lib/sync/index.ts";
import { indexedDbMarks, useMarkStore } from "../../lib/ui/client-once.ts";
import { AppendUnknown, type ClientSettings } from "../../lib/ui/client-settings.ts";
import type { Permissions } from "../../lib/policy/index.ts";
import { LogoutStopped, type LogoutResumeResult } from "../../lib/ui/client-logout.ts";
import type { PendingApproval } from "../../lib/ui/client-pending.ts";
import {
  NarrowedOnly,
  SingleUnsettled,
  type NarrowResult,
} from "../../lib/ui/client-permissions.ts";
import {
  CancelPending,
  ProvisionalUnknown,
  type ReapprovalState,
} from "../../lib/ui/client-reapproval.ts";
import type { ClientEnv } from "../../lib/ui/client-sheets.ts";
import { reduces } from "../../lib/ui/kind-grants.ts";
import type { ClientRow } from "../../lib/ui/clients.ts";
import type { PermissionsV2 } from "../../lib/sync/types.ts";
import { harnessHooks } from "./harness-state.svelte.ts";
import { harnessSavedClients } from "./harness-saved-clients.ts";

/** 試験用のビルドに入ったことを、ビルドの検査（`check-ui-harness.mjs`）が確かめる印。 */
export const HARNESS_CLIENTS_MARK = "rime-ui-harness:clients";

export interface HarnessClientsConfig {
  /** 共有（API 版 2）の作り物のアカウントにする。既定は版 1。 */
  shared?: boolean;
  /** 起動の前に保存に置く承認（`narrowing`: 接続中の行の承認し直し、`single`: ブロック中の行の解除）。 */
  savedApprovals?: ("narrowing" | "single")[];
  /** 保存した承認の再開の決まり方（既定は `pending`＝まだ確定しない）。 */
  resume?: "pending" | "ok";
  /** 「切断の途中」の行と、その保存した切断を置き、再開の決まり方を選ぶ。 */
  savedLogout?: "completed" | "failed";
  /** 起動の再開（`resumeApprovals`・`resumeLogouts`）を、`release` まで止める。 */
  holdResume?: boolean;
}

/** 作り物の行の鍵（試験と同じ値。`e2e/clients-support.ts`）。 */
export const CONNECTED = "a1".repeat(32);
export const BLOCKED = "b2".repeat(32);
export const ENDING = "c3".repeat(32);
export const SIGNER = "c".repeat(64);
export const USER = "e".repeat(64);
const PEER = "12".repeat(32);
const DEVICE = "1".repeat(64);

type Name = keyof ClientEnv;

/** 試験が選ぶ結果。 */
type Outcome =
  | "ok"
  | "unavailable"
  /** 追記の応答が無い（着いていない）。 */
  | "append-unknown"
  /** 追記は着いたが、応答が無い。 */
  | "append-landed-unknown"
  | "conflict"
  | "logout-stopped"
  | "narrowed-paused-unsaved"
  | "narrowed-paused-saved"
  /** 保存を確かめられない（`SAVE_UNKNOWN`）。 */
  | "narrowed-paused-unknown"
  | "single-unconfirmed-unsaved"
  | "single-unconfirmed-saved"
  | "cancel-pending-unsaved"
  | "provisional-unknown-unsaved";

interface Held {
  name: Name;
  resolve: (outcome: Outcome) => void;
}

interface ClientsLog {
  calls: Partial<Record<Name, number>>;
  /** 呼び出しの順と引数の要約（`restrictClient a1a1a1a1 block` など）。 */
  sent: string[];
  /** 切断の作り物の ID（呼び出しごと。保存した切断を続けたら同じ ID）。 */
  logoutIds: string[];
  /** 作り物の権限ログへの追記の試み（`<operationId> @<H の seq> <応答>`）。 */
  appends: string[];
}

type Restrict = Extract<LogDecision, { kind: "restrict" }>;

function session(client: string, state: ClientSession["state"], generation: number) {
  return {
    client_key: client,
    signer_key: SIGNER,
    state,
    generation,
    updated_at: 1_790_000_000,
    updated_by: DEVICE,
  } satisfies ClientSession;
}

const NO_PERMISSIONS: Permissions = { methods: [], kinds: [] };

const V1_WIDE: Permissions = {
  methods: ["get_public_key", "sign_event"],
  kinds: [{ from: 1, to: 1 }],
};

const V2_WIDE: PermissionsV2 = {
  signKinds: [1],
  legacyKindRanges: [{ from: 40_000, to: 50_000 }],
  crypto: [{ method: "nip44_encrypt", peer: PEER }],
};

function initialRows(shared: boolean, ending: boolean): ClientRow[] {
  const basis = 1_799_999_940;
  return [
    {
      client: CONNECTED,
      connected: true,
      blocked: false,
      permissions: shared ? undefined : V1_WIDE,
      ...(shared ? { permissionsV2: V2_WIDE } : {}),
      session: session(CONNECTED, "known", 1),
      connectionSeq: 3,
      logoutPending: false,
      startBasis: basis,
    },
    {
      client: BLOCKED,
      connected: false,
      blocked: true,
      permissions: undefined,
      session: session(BLOCKED, "blocked", 2),
      connectionSeq: 4,
      logoutPending: false,
      startBasis: basis,
    },
    ...(ending ? [endingRow(basis)] : []),
  ];
}

function endingRow(basis: number): ClientRow {
  return {
    client: ENDING,
    connected: false,
    blocked: false,
    permissions: undefined,
    session: session(ENDING, "known", 1),
    connectionSeq: 5,
    logoutPending: true,
    startBasis: basis,
  };
}

function short(key: string): string {
  return key.slice(0, 8);
}

/** 作り物の権限ログ（head と、H + 1 の後続）。 */
interface FakeLog {
  head: SyncHead;
  /** seq → その位置の記録と、親の hash（`successorOf` が照らす）。`readable: false` は後続を持たない（捨てた）。 */
  entries: Map<number, { parent: string; record: LogRecord; readable: boolean }>;
  unreadable: boolean;
}

function hashAt(seq: number, salt = ""): string {
  return `${salt}${seq.toString(16)}`.padStart(64, "0").slice(-64);
}

export function harnessClientEnv(config: HarnessClientsConfig): {
  env: ClientEnv;
  log: PermissionLog;
} {
  const hooks = harnessHooks();
  hooks["savedClients"] = harnessSavedClients();
  const shared = config.shared === true;
  let rows = initialRows(shared, config.savedLogout !== undefined);
  const log: ClientsLog = { calls: {}, sent: [], logoutIds: [], appends: [] };
  const fake: FakeLog = {
    head: { seq: 10, hash: hashAt(10) },
    entries: new Map(),
    unreadable: false,
  };
  /** 最後に応答を返さなかった追記（`logState` が着かせる）。 */
  let lastUnknown: Restrict | undefined;
  const holding = new Set<Name>(
    config.holdResume === true ? ["resumeApprovals", "resumeLogouts"] : [],
  );
  const held: Held[] = [];
  const once = new Map<Name, Outcome>();
  let listFails = false;
  let storageFails = false;
  let sequence = 0;
  /** ブロック・すべての許可の取り消しの作り物の operationId（切断の ID の連番と分ける）。 */
  let restricts = 0;
  /** 保存した切断（アプリ → 作り物の ID と、切断する接続の世代）。「切断の途中」の行は、保存した切断を持つ。 */
  const savedLogouts = new Map<string, { id: string; generation: number }>(
    config.savedLogout === undefined ? [] : [[ENDING, { id: "logout-0", generation: 1 }]],
  );
  let logoutResume = config.savedLogout ?? "failed";
  /** 保存にある承認（作り物の operationId → 写し）。 */
  const savedApprovals = new Map<string, PendingApproval>();
  /** 手元の写し（作り物の operationId → 今の様子）。 */
  const ops = new Map<
    string,
    { phase: ReapprovalState; saved: boolean | undefined; continued: () => Error }
  >();

  const count = (name: Name, detail: string): void => {
    log.calls[name] = (log.calls[name] ?? 0) + 1;
    log.sent.push(detail === "" ? name : `${name} ${detail}`);
  };
  const change = (client: string, update: Partial<ClientRow>): void => {
    rows = rows.map((row) => (row.client === client ? { ...row, ...update } : row));
  };
  const rowOf = (client: string): ClientRow | undefined =>
    rows.find((row) => row.client === client);
  const generation = (client: string): number => rowOf(client)?.session?.generation ?? 0;
  const saveLogout = (client: string, id: string, shownGeneration: number): void => {
    savedLogouts.set(client, { id, generation: shownGeneration });
    change(client, { logoutPending: true });
  };
  const dropLogout = (client: string): void => {
    savedLogouts.delete(client);
    change(client, { logoutPending: false });
  };
  /** 許可を、版に合わせて行に写す。 */
  const grant = (client: string, permissions: Permissions | PermissionsV2): void => {
    change(client, "signKinds" in permissions ? { permissionsV2: permissions } : { permissions });
  };
  /** 取り消したあとの空の許可（本物の `narrowTo` の `empty`。client-permissions.ts の 2 段の縮小）。 */
  const emptied = (): Permissions | PermissionsV2 =>
    shared ? { signKinds: [], crypto: [] } : { methods: [], kinds: [] };
  /** 確定を写した操作（同じ操作を二度写さない）。 */
  const granted = new Set<string>();
  /** 承認の確定を、作り物の「サーバ」の行に写す（解除は接続も戻す。どちらも、その操作の `op.permissions`）。 */
  const confirmGrant = (op: PendingApproval): void => {
    if (granted.has(op.operationId)) return;
    granted.add(op.operationId);
    if (op.kind === "unblock")
      change(op.client, {
        connected: true,
        blocked: false,
        session: session(op.client, "known", generation(op.client) + 1),
      });
    grant(op.client, op.permissions);
  };
  /**
   * 手元の写しを覚え、操作の失敗を返す。`continued` は、続けたときに（まだ決まっていなければ）本物の
   * `continueApproval` が投げる種類の失敗（`NarrowedOnly`・`SingleUnsettled` は操作の入口だけが投げる）。
   */
  const remember = (
    op: PendingApproval,
    phase: ReapprovalState,
    saved: boolean | undefined,
    thrown: Error,
    continued: () => Error,
  ): Error => {
    ops.set(op.operationId, { phase, saved, continued });
    return thrown;
  };

  /** 作り物の手元の写し。`permissions` は、その操作が確定したら付く許可（既定は今の行の許可）。 */
  function fakeOp(
    client: string,
    stage: PendingApproval["stage"],
    permissions?: Permissions | PermissionsV2,
  ): PendingApproval {
    sequence += 1;
    const row = rowOf(client);
    return {
      v: 2,
      operationId: `op-${sequence}`,
      accountId: "a".repeat(64),
      signerKey: SIGNER,
      deviceKey: DEVICE,
      client,
      expectedGeneration: generation(client),
      kind: "reauthorize",
      permissions: permissions ?? row?.permissionsV2 ?? row?.permissions ?? emptied(),
      stage,
    };
  }

  // 起動の前に保存に置く承認。続けても決まらない間は、本物の再開と同じく通信の失敗を返す。
  // 2 段の縮小は、1 段目の取り消しが確定した後の状態（行の許可は空。写しの `shown.permissions` も、本物の
  // `narrowTo` と同じく空）で置き、確定したら残す許可（旧版の範囲を除いた許可）が付く。解除は最小の許可が付く。
  for (const kind of config.savedApprovals ?? []) {
    const narrowing = kind === "narrowing";
    const client = narrowing ? CONNECTED : BLOCKED;
    const kept: PermissionsV2 = narrowing
      ? { signKinds: V2_WIDE.signKinds, crypto: V2_WIDE.crypto }
      : { signKinds: [1], crypto: [] };
    if (narrowing) grant(client, emptied());
    const op: PendingApproval = {
      ...fakeOp(client, "http", kept),
      kind: narrowing ? "reauthorize" : "unblock",
      ...(narrowing ? { shown: { permissions: emptied(), connectionSeq: 3, narrowedAt: 10 } } : {}),
    };
    savedApprovals.set(op.operationId, op);
    ops.set(op.operationId, {
      phase: config.resume === "ok" ? "reapproved" : narrowing ? "paused" : "unconfirmed",
      saved: true,
      continued: () => new ApiFailure("unavailable"),
    });
  }

  /** 作り物の検証済みのスナップショット（head と後続だけを本物の形で持つ）。 */
  function snapshotOf(): PermissionSnapshot {
    const head = { ...fake.head };
    return {
      head,
      anchor: new Uint8Array(),
      clients: new Map(),
      pending: new Map(),
      secrets: new Set(),
      successorOf: (after: SyncHead) => {
        const next = fake.entries.get(after.seq + 1);
        return next === undefined || !next.readable || next.parent !== after.hash
          ? undefined
          : { kind: "record" as const, seq: after.seq + 1, record: next.record };
      },
      currentRequest: () => {},
    } as unknown as PermissionSnapshot;
  }

  /** 記録を head の次に置く（`readable: false` は、後続として読めない）。 */
  function land(record: LogRecord, readable = true): number {
    const seq = fake.head.seq + 1;
    fake.entries.set(seq, { parent: fake.head.hash, record, readable });
    fake.head = { seq, hash: hashAt(seq) };
    return seq;
  }

  /** 作り物の権限ログ（ページの `settings.log`。`appendDecision` だけが試験の結果で決まる）。 */
  const permissionLog = {
    catchUp: () =>
      Promise.resolve(
        fake.unreadable
          ? { result: "unavailable" as const, reason: "transport" as const }
          : { result: "current" as const, snapshot: snapshotOf() },
      ),
    appendDecision: async (
      after: PermissionSnapshot,
      decision: LogDecision,
    ): Promise<AppendResult> => {
      if (decision.kind !== "restrict") return { result: "invalid_request", reason: "decision" };
      const name: Name = decision.effect.kind === "logout" ? "logoutClient" : "restrictClient";
      const outcome = await outcomeOf(name);
      appending.set(decision.operationId, outcome);
      const note = (reply: string) => {
        log.appends.push(`${decision.operationId} @${after.head.seq} ${reply}`);
      };
      if (after.head.seq !== fake.head.seq || after.head.hash !== fake.head.hash) {
        note("behind");
        return { result: "behind", head: fake.head.seq };
      }
      if (outcome === "conflict") {
        note("behind");
        return { result: "behind", head: fake.head.seq };
      }
      if (outcome === "append-unknown") {
        lastUnknown = decision;
        note("unavailable");
        return { result: "unavailable", reason: "transport" };
      }
      const seq = land(decision);
      if (outcome === "append-landed-unknown") {
        note("unavailable (landed)");
        return { result: "unavailable", reason: "transport" };
      }
      note("appended");
      return { result: "appended", seq };
    },
    issueBunkerSecret: () => Promise.resolve({ result: "invalid_secret" as const }),
  } as unknown as PermissionLog;
  /** 追記の結果（operationId → 試験が選んだ結果）。 */
  const appending = new Map<string, Outcome>();

  /**
   * 渡された `settings.log`（ページの (C) では、結果不明の印を書く包み）を通して追記し、試験が選んだ結果を返す。
   * 本物と同じく、送る前のスナップショットの head に条件つきで送る。
   */
  async function appendThrough(settings: ClientSettings, decision: Restrict): Promise<Outcome> {
    const read = await settings.log.catchUp();
    if (read.result !== "current") return "unavailable";
    await settings.log.appendDecision(read.snapshot, decision);
    return appending.get(decision.operationId) ?? "ok";
  }

  /** 結果を、本物の例外の型で作る（成功は null）。手元の写しを持つ結果は、`ops` に覚える。 */
  // oxlint-disable-next-line typescript/consistent-return -- 結果の種類を網羅した switch（どの場合も返す）
  function failure(
    outcome: Outcome,
    client: string,
    intended?: Permissions | PermissionsV2,
  ): Error | null {
    switch (outcome) {
      case "unavailable":
        return new ApiFailure("unavailable");
      case "append-unknown":
      case "append-landed-unknown":
        // 追記の応答が無い（本物の `append` の AppendUnknown。送った時点の head を持つ）。
        return new AppendUnknown(snapshotOf());
      case "conflict":
        return new ApiFailure("conflict");
      case "logout-stopped":
        return new LogoutStopped(client, new ApiFailure("forbidden"));
      case "narrowed-paused-unsaved":
      case "narrowed-paused-saved":
      case "narrowed-paused-unknown": {
        // 1 段目（取り消し）は確定した: 行の許可は空。承認し直しの理由は、保存の状況を伝える未確定の失敗。
        grant(client, emptied());
        const op = fakeOp(client, "http", intended);
        const saved =
          outcome === "narrowed-paused-unknown" ? undefined : outcome === "narrowed-paused-saved";
        return remember(
          op,
          "paused",
          saved,
          new NarrowedOnly(
            new SingleUnsettled(new ApiFailure("unavailable"), client, "paused", op, saved),
            client,
            10 + sequence,
            "paused",
            op,
          ),
          () => new ApiFailure("unavailable"),
        );
      }
      case "single-unconfirmed-unsaved":
      case "single-unconfirmed-saved": {
        const op = fakeOp(client, "http", intended);
        const saved = outcome === "single-unconfirmed-saved";
        return remember(
          op,
          "unconfirmed",
          saved,
          new SingleUnsettled(new ApiFailure("unavailable"), client, "unconfirmed", op, saved),
          () => new ApiFailure("unavailable"),
        );
      }
      case "cancel-pending-unsaved": {
        const op = { ...fakeOp(client, "cancel", intended), cancelReason: "conflict" as const };
        const pending = () => new CancelPending(op, "conflict", false, undefined, false);
        return remember(op, "cancelling", false, pending(), pending);
      }
      case "provisional-unknown-unsaved": {
        const op = fakeOp(client, "provisional", intended);
        const unknown = () => new ProvisionalUnknown(op, false);
        return remember(op, "unconfirmed", false, unknown(), unknown);
      }
      case "ok":
        return null;
    }
  }

  /** 呼び出しの終わり方を決める（保持・次の一回・成功）。 */
  function outcomeOf(name: Name): Promise<Outcome> {
    const next = once.get(name);
    if (next !== undefined) {
      once.delete(name);
      return Promise.resolve(next);
    }
    if (!holding.has(name)) return Promise.resolve("ok");
    return new Promise<Outcome>((resolve) => {
      held.push({ name, resolve });
    });
  }

  /** 操作を一回: 結果を待ち、成功なら `apply` で行を変え、失敗なら本物の型の例外を投げる。 */
  async function operate<T>(
    name: Name,
    client: string,
    detail: string,
    apply: () => T,
    onFailure?: (outcome: Outcome) => void,
    intended?: Permissions | PermissionsV2,
  ): Promise<T> {
    count(name, `${short(client)}${detail === "" ? "" : ` ${detail}`}`);
    const outcome = await outcomeOf(name);
    const error = failure(outcome, client, intended);
    if (error !== null) {
      onFailure?.(outcome);
      throw error;
    }
    return apply();
  }

  /** アプリごとの切断のロック（本物の `rime:client-logout:…` の Web Lock と同じく、一つずつ進める）。 */
  const logoutLocks = new Map<string, Promise<unknown>>();
  function withLogoutLock<T>(client: string, work: () => Promise<T>): Promise<T> {
    const next = (logoutLocks.get(client) ?? Promise.resolve()).then(work);
    logoutLocks.set(
      client,
      next.catch(() => {}),
    );
    return next;
  }

  /** ロックの中の切断（本物の `logoutClient` と同じ分かれ方）。 */
  async function logout(
    settings: ClientSettings,
    row: ClientRow,
    fresh: (() => Promise<void>) | undefined,
  ): Promise<void> {
    const shownGeneration = row.session?.generation ?? 0;
    const saved = savedLogouts.get(row.client)?.id;
    if (saved === undefined) {
      // 本物と同じく、保存が無く、行が `known` でなければ conflict（L121 の N3）。新しい ID を作る分岐だけ、門を通す。
      if (row.session?.state !== "known") throw new ApiFailure("conflict");
      await fresh?.();
    }
    const current = rowOf(row.client)?.session;
    if (
      saved === undefined &&
      current?.state === "logged_out" &&
      current.generation === shownGeneration + 1
    ) {
      // 前の呼び出しが同じ接続を切断し終えていた: 新しい ID を作るが、追記も終了の要求も送らずに終わる。
      count("logoutClient", `${short(row.client)} gen ${shownGeneration} ended`);
      log.logoutIds.push(`logout-${(sequence += 1)}`);
      return;
    }
    // 保存した切断があれば同じ ID で続け、無ければ新しい ID を作って先に保存する。
    const id = saved ?? `logout-${(sequence += 1)}`;
    saveLogout(row.client, id, savedLogouts.get(row.client)?.generation ?? shownGeneration);
    log.logoutIds.push(id);
    count("logoutClient", `${short(row.client)} gen ${shownGeneration}`);
    const outcome = await appendThrough(settings, {
      kind: "restrict",
      client: row.client,
      effect: { kind: "logout" },
      operationId: id,
    });
    const error = failure(outcome, row.client);
    if (error !== null) {
      // 本物（`finishLogout`）と同じく、止まった（LogoutStopped）ときだけ保存を消す。ふつうの conflict（ログの
      // 追記の競合など）や結果が分からない失敗は、再試行できる（RETRYABLE）ので保存を残す。
      if (outcome === "logout-stopped") dropLogout(row.client);
      throw error;
    }
    dropLogout(row.client);
    change(row.client, {
      connected: false,
      session: session(row.client, "logged_out", generation(row.client) + 1),
    });
  }

  hooks["clients"] = {
    mark: HARNESS_CLIENTS_MARK,
    log: (): ClientsLog => structuredClone(log),
    hold: (name: Name) => {
      holding.add(name);
    },
    next: (name: Name, outcome: Outcome) => {
      once.set(name, outcome);
    },
    /** 保持を外し、保持していた呼び出しをすべて、その結果で終える。 */
    release: (outcome: Outcome = "ok") => {
      holding.clear();
      for (const entry of held.splice(0)) entry.resolve(outcome);
    },
    held: (): number => held.length,
    failList: () => {
      listFails = true;
    },
    failStorage: (value = true) => {
      storageFails = value;
    },
    dropSavedLogout: (client: string) => {
      dropLogout(client);
    },
    /** 手元の写しの操作を、すべて、その様子に決める（既定は確定）。 */
    settle: (phase: ReapprovalState = "reapproved") => {
      for (const [id, entry] of ops) ops.set(id, { ...entry, phase });
    },
    /** 保存した切断の再開の決まり方を変える。 */
    logoutResume: (value: "completed" | "failed") => {
      logoutResume = value;
    },
    /** 作り物の「サーバ」の一覧から、その行を消す（docs/ui-s6-plan.md 4.4 の 20）。 */
    dropRow: (client: string) => {
      rows = rows.filter((row) => row.client !== client);
    },
    /** 先頭 16 桁が同じ別の行を足す（4.4 の 20。開いたシートの対象は変わらない）。 */
    twinRow: (client: string) => {
      const source = rowOf(client);
      if (source === undefined) return;
      const twin = `${client.slice(0, 16)}${"9".repeat(48)}`;
      rows = [
        ...rows,
        { ...structuredClone(source), client: twin, session: session(twin, "known", 1) },
      ];
    },
    /** その行の接続を新しくする（別の端末が切断し、同じアプリがつなぎ直した。4.4 の 9）。 */
    reconnect: (client: string) => {
      change(client, {
        session: session(client, "known", generation(client) + 2),
        connectionSeq: (rowOf(client)?.connectionSeq ?? 0) + 10,
      });
    },
    /**
     * 検証済みのログを変える（docs/ui-s6-plan.md 4.4 の 26）。`landed`: 応答の無かった追記が H + 1 に着いた。`other`:
     * H + 1 に別の記録。`beyond`: head が H を越えたが、後続を持たない。`fork`: head の seq は同じで hash が違う。
     * `unreadable`・`readable`: ログを読めない・読める。
     */
    logState: (kind: "landed" | "other" | "beyond" | "fork" | "unreadable" | "readable") => {
      if (kind === "landed" && lastUnknown !== undefined) land(lastUnknown);
      else if (kind === "other")
        land({
          kind: "restrict",
          client: CONNECTED,
          effect: { kind: "revoke" },
          operationId: "other-1",
        });
      else if (kind === "beyond") {
        land(
          {
            kind: "restrict",
            client: CONNECTED,
            effect: { kind: "revoke" },
            operationId: "lost-1",
          },
          false,
        );
        land({
          kind: "restrict",
          client: CONNECTED,
          effect: { kind: "revoke" },
          operationId: "lost-2",
        });
      } else if (kind === "fork")
        fake.head = { seq: fake.head.seq, hash: hashAt(fake.head.seq, "f") };
      else fake.unreadable = kind === "unreadable";
    },
    /**
     * 結果不明の印の保存を壊す（docs/ui-s6-plan.md 4.4 の 28）。`write`: 書けない。`read`: 読めない（書けない）。
     * `writeAfter`: 次の一回の書き込みの後から書けない。`none`: 本物に戻す。
     */
    failMarks: (mode: "write" | "read" | "writeAfter" | "remove" | "none") => {
      if (mode === "none") {
        useMarkStore();
        return;
      }
      let writes = 0;
      useMarkStore({
        all: (accountId) =>
          mode === "read" ? Promise.reject(new Error("harness")) : indexedDbMarks.all(accountId),
        put: (mark) => {
          writes += 1;
          return mode === "write" || mode === "read" || (mode === "writeAfter" && writes > 1)
            ? Promise.reject(new Error("harness"))
            : indexedDbMarks.put(mark);
        },
        remove: (key) =>
          mode === "read" || mode === "remove"
            ? Promise.reject(new Error("harness"))
            : indexedDbMarks.remove(key),
        beforePublish: (removed) =>
          (mode === "read" || mode === "remove") && removed.length > 0
            ? Promise.reject(new Error("harness"))
            : Promise.resolve(),
      });
    },
  };

  /** 保持の間は止め、解いたら進める（再開の関数。結果は `settle`・`logoutResume` で決める）。 */
  const waitIfHeld = (name: Name): Promise<unknown> =>
    holding.has(name)
      ? new Promise<Outcome>((resolve) => {
          held.push({ name, resolve });
        })
      : Promise.resolve();

  const env: ClientEnv = {
    listClients: async () => {
      count("listClients", "");
      await Promise.resolve();
      if (listFails) {
        listFails = false;
        throw new ApiFailure("unavailable");
      }
      return structuredClone(rows);
    },
    resumeApprovals: async (_settings, settled) => {
      count("resumeApprovals", [...savedApprovals.keys()].join(","));
      await waitIfHeld("resumeApprovals");
      // 本物（client-approval.ts の `resumeApprovals`）と同じく、一件が失敗しても残りを続け、`settled` に一件ずつ
      // 伝え、最後に最初の失敗と同じオブジェクトを投げる（ページは、伝え済みの失敗と同じものかで全体の文を決める）。
      let first: Error | undefined;
      let done = 0;
      for (const [id, op] of savedApprovals) {
        const entry = ops.get(id);
        if (entry?.phase === "reapproved") {
          savedApprovals.delete(id);
          confirmGrant(op);
          done += 1;
          settled?.(op);
        } else {
          const error = entry?.continued() ?? new ApiFailure("unavailable");
          first ??= error;
          settled?.(op, error);
        }
      }
      if (first !== undefined) throw first;
      return done;
    },
    savedNarrowings: () => {
      count("savedNarrowings", "");
      if (storageFails) throw new ApiFailure("storage_failed");
      return [...savedApprovals.values()].filter((op) => op.shown?.narrowedAt !== undefined);
    },
    newerOperations: () => [],
    copySaved: (_settings, op) => ops.get(op.operationId)?.saved ?? false,
    reapprovalOutcome: async (_settings, op) => {
      count("reapprovalOutcome", op.operationId);
      await Promise.resolve();
      return ops.get(op.operationId)?.phase ?? "unknown";
    },
    continueApproval: async (_settings, op) => {
      count("continueApproval", op.operationId);
      await Promise.resolve();
      const entry = ops.get(op.operationId);
      if (entry === undefined) return;
      if (entry.phase === "reapproved") {
        confirmGrant(op);
        return;
      }
      throw entry.continued();
    },
    discardUnverifiable: async (_settings, op) => {
      count("discardUnverifiable", op.operationId);
      await Promise.resolve();
      return false;
    },
    resumeLogouts: async () => {
      const entries = [...savedLogouts];
      count("resumeLogouts", entries.map(([, { id }]) => id).join(","));
      await waitIfHeld("resumeLogouts");
      // 本物と同じく、アプリごとの切断のロックを待ち、ロックの中で保存を読み直す（`client-logout.ts` の
      // `resumeLogout`）。待つ間に別の呼び出しが片付けていたら、行の状態で照合する。
      return Promise.all(
        entries.map(([client, { id, generation: target }]) =>
          withLogoutLock(client, (): Promise<LogoutResumeResult> => {
            if (savedLogouts.get(client)?.id !== id) {
              // 本物の `ended`: 終わったのが、保存した切断の接続（元の世代 + 1 の logged_out）のときだけ完了。
              const now = rowOf(client)?.session;
              return Promise.resolve({
                client,
                status:
                  now?.state === "logged_out" && now.generation === target + 1
                    ? "completed"
                    : "skipped",
              });
            }
            if (logoutResume === "failed")
              return Promise.resolve({
                client,
                status: "failed",
                cause: new ApiFailure("unavailable"),
              });
            dropLogout(client);
            change(client, {
              connected: false,
              session: session(client, "logged_out", generation(client) + 1),
            });
            return Promise.resolve({ client, status: "completed" });
          }),
        ),
      );
    },
    logoutClient: (settings, row, fresh) =>
      withLogoutLock(row.client, () => logout(settings, row, fresh)),
    restrictClient: async (settings, client, effect, gen) => {
      count("restrictClient", `${short(client)} ${effect} gen ${gen}`);
      const outcome = await appendThrough(settings, {
        kind: "restrict",
        client,
        effect: { kind: effect },
        operationId: `restrict-${(restricts += 1)}`,
      });
      const error = failure(outcome, client);
      if (error !== null) throw error;
      if (effect === "block")
        change(client, {
          connected: false,
          blocked: true,
          session: session(client, "blocked", generation(client) + 1),
        });
      else
        change(client, {
          permissions: shared ? undefined : { methods: [], kinds: [] },
          ...(shared ? { permissionsV2: { signKinds: [], crypto: [] } } : {}),
        });
    },
    approveClient: (_settings, client, kind, permissions) =>
      operate(
        "approveClient",
        client,
        kind,
        () => {
          grant(client, permissions);
          return rowOf(client)?.session;
        },
        undefined,
        permissions,
      ),
    unblockClient: (_settings, client, permissions) =>
      operate(
        "unblockClient",
        client,
        "",
        () => {
          change(client, {
            connected: true,
            blocked: false,
            session: session(client, "known", generation(client) + 1),
          });
          grant(client, permissions);
        },
        undefined,
        permissions,
      ),
    saveGrant: (_settings, row, next) =>
      operate(
        "saveGrant",
        row.client,
        "",
        (): NarrowResult | "widened" => {
          const narrows = reduces(row.permissionsV2 ?? row.permissions ?? NO_PERMISSIONS, next);
          grant(row.client, next);
          return narrows ? "reapproved" : "widened";
        },
        undefined,
        next,
      ),
    revokeRange: (_settings, row, range) => {
      // 残す許可（本物の `revokeRange` が承認し直す集合）: 旧版の範囲を除いた今の許可。
      const v2 = rowOf(row.client)?.permissionsV2;
      const kept = v2 === undefined ? undefined : { ...v2, legacyKindRanges: [] };
      return operate(
        "revokeRange",
        row.client,
        `${range.from}-${range.to}`,
        (): NarrowResult => {
          if (kept !== undefined) grant(row.client, kept);
          return "reapproved";
        },
        undefined,
        kept,
      );
    },
    setSignKind: (_settings, row, kind, on) => {
      const v2 = rowOf(row.client)?.permissionsV2;
      const next =
        v2 === undefined
          ? undefined
          : {
              ...v2,
              signKinds: on
                ? [...new Set([...v2.signKinds, kind])]
                : v2.signKinds.filter((value) => value !== kind),
            };
      return operate(
        "setSignKind",
        row.client,
        `${kind} ${on ? "on" : "off"}`,
        () => {
          if (next !== undefined) grant(row.client, next);
        },
        undefined,
        next,
      );
    },
    setDecryptAll: (_settings, row, on) => {
      const { decryptAll: _, ...rest } = rowOf(row.client)?.permissionsV2 ?? {
        signKinds: [],
        crypto: [],
      };
      const next: PermissionsV2 = on ? { ...rest, decryptAll: true } : rest;
      return operate(
        "setDecryptAll",
        row.client,
        on ? "on" : "off",
        () => {
          grant(row.client, next);
        },
        undefined,
        next,
      );
    },
    revokeScope: (_settings, client, scope) =>
      operate(
        "revokeScope",
        client,
        "method" in scope
          ? scope.method
          : "signKind" in scope
            ? `kind ${scope.signKind}`
            : "decryptAll",
        () => {
          const v2 = rowOf(client)?.permissionsV2;
          if (v2 === undefined) return;
          change(client, {
            permissionsV2:
              "method" in scope
                ? {
                    ...v2,
                    crypto: v2.crypto.filter(
                      (entry) => entry.method !== scope.method || entry.peer !== scope.peer,
                    ),
                  }
                : "signKind" in scope
                  ? { ...v2, signKinds: v2.signKinds.filter((kind) => kind !== scope.signKind) }
                  : { signKinds: v2.signKinds, crypto: v2.crypto },
          });
        },
      ),
  };
  return { env, log: permissionLog };
}
