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
 *   で保存を消せる）。ID は作り物の連番で、試験が「同じ ID か」を読む。
 *
 * 文書ごとに一つ（再読み込みで初めからになる）。同じ文書の中でルートを移っても残る（アプリの状態と同じ）。
 */
import type { ClientSession } from "@rime/api-types";
import { ApiFailure } from "../../lib/api/index.ts";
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

/** 作り物の行の鍵（試験と同じ値。`e2e/clients-regression.spec.ts`）。 */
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
  | "conflict"
  | "logout-stopped"
  | "narrowed-paused-unsaved"
  | "narrowed-paused-saved"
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
}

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

export function harnessClientEnv(config: HarnessClientsConfig): ClientEnv {
  const hooks = harnessHooks();
  const shared = config.shared === true;
  let rows = initialRows(shared, config.savedLogout !== undefined);
  const log: ClientsLog = { calls: {}, sent: [], logoutIds: [] };
  const holding = new Set<Name>(
    config.holdResume === true ? ["resumeApprovals", "resumeLogouts"] : [],
  );
  const held: Held[] = [];
  const once = new Map<Name, Outcome>();
  let listFails = false;
  let storageFails = false;
  let sequence = 0;
  /** 保存した切断（アプリ → 作り物の ID）。「切断の途中」の行は、保存した切断を持つ。 */
  const savedLogouts = new Map<string, string>(
    config.savedLogout === undefined ? [] : [[ENDING, "logout-0"]],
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
  const saveLogout = (client: string, id: string): void => {
    savedLogouts.set(client, id);
    change(client, { logoutPending: true });
  };
  const dropLogout = (client: string): void => {
    savedLogouts.delete(client);
    change(client, { logoutPending: false });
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

  function fakeOp(client: string, stage: PendingApproval["stage"]): PendingApproval {
    sequence += 1;
    return {
      v: 2,
      operationId: `op-${sequence}`,
      accountId: "a".repeat(64),
      signerKey: SIGNER,
      deviceKey: DEVICE,
      client,
      expectedGeneration: generation(client),
      kind: "reauthorize",
      permissions: shared ? { signKinds: [1], crypto: [] } : V1_WIDE,
      stage,
    };
  }

  // 起動の前に保存に置く承認。続けても決まらない間は、本物の再開と同じく通信の失敗を返す。
  for (const kind of config.savedApprovals ?? []) {
    const narrowing = kind === "narrowing";
    const op: PendingApproval = {
      ...fakeOp(narrowing ? CONNECTED : BLOCKED, "http"),
      kind: narrowing ? "reauthorize" : "unblock",
      ...(narrowing ? { shown: { permissions: V2_WIDE, connectionSeq: 3, narrowedAt: 10 } } : {}),
    };
    savedApprovals.set(op.operationId, op);
    ops.set(op.operationId, {
      phase: config.resume === "ok" ? "reapproved" : narrowing ? "paused" : "unconfirmed",
      saved: true,
      continued: () => new ApiFailure("unavailable"),
    });
  }

  /** 保存した承認の確定を、作り物の「サーバ」の行に写す。 */
  const confirmSaved = (op: PendingApproval): void => {
    if (op.kind === "unblock")
      change(op.client, {
        connected: true,
        blocked: false,
        session: session(op.client, "known", generation(op.client) + 1),
      });
  };

  /** 結果を、本物の例外の型で作る（成功は null）。手元の写しを持つ結果は、`ops` に覚える。 */
  // oxlint-disable-next-line typescript/consistent-return -- 結果の種類を網羅した switch（どの場合も返す）
  function failure(outcome: Outcome, client: string): Error | null {
    switch (outcome) {
      case "unavailable":
        return new ApiFailure("unavailable");
      case "conflict":
        return new ApiFailure("conflict");
      case "logout-stopped":
        return new LogoutStopped(client, new ApiFailure("forbidden"));
      case "narrowed-paused-unsaved":
      case "narrowed-paused-saved": {
        const op = fakeOp(client, "http");
        const saved = outcome === "narrowed-paused-saved";
        // 1 段目（取り消し）は確定した。承認し直しの理由は、保存の状況を伝える未確定の失敗。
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
        const op = fakeOp(client, "http");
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
        const op = { ...fakeOp(client, "cancel"), cancelReason: "conflict" as const };
        const pending = () => new CancelPending(op, "conflict", false, undefined, false);
        return remember(op, "cancelling", false, pending(), pending);
      }
      case "provisional-unknown-unsaved": {
        const op = fakeOp(client, "provisional");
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
  ): Promise<T> {
    count(name, `${short(client)}${detail === "" ? "" : ` ${detail}`}`);
    const outcome = await outcomeOf(name);
    const error = failure(outcome, client);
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
  function logout(row: ClientRow): Promise<void> {
    const shownGeneration = row.session?.generation ?? 0;
    const saved = savedLogouts.get(row.client);
    const current = rowOf(row.client)?.session;
    if (
      saved === undefined &&
      current?.state === "logged_out" &&
      current.generation === shownGeneration + 1
    ) {
      // 前の呼び出しが同じ接続を切断し終えていた: 新しい ID を作るが、追記も終了の要求も送らずに終わる。
      count("logoutClient", `${short(row.client)} gen ${shownGeneration} ended`);
      log.logoutIds.push(`logout-${(sequence += 1)}`);
      return Promise.resolve();
    }
    // 保存した切断があれば同じ ID で続け、無ければ新しい ID を作って先に保存する。
    const id = saved ?? `logout-${(sequence += 1)}`;
    saveLogout(row.client, id);
    log.logoutIds.push(id);
    return operate(
      "logoutClient",
      row.client,
      `gen ${shownGeneration}`,
      () => {
        dropLogout(row.client);
        change(row.client, {
          connected: false,
          session: session(row.client, "logged_out", generation(row.client) + 1),
        });
      },
      (outcome) => {
        // 本物と同じく、止まった（LogoutStopped）・成否が確定した失敗では保存を消す。結果が分からなければ残す。
        if (outcome === "logout-stopped" || outcome === "conflict") dropLogout(row.client);
      },
    );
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
  };

  /** 保持の間は止め、解いたら進める（再開の関数。結果は `settle`・`logoutResume` で決める）。 */
  const waitIfHeld = (name: Name): Promise<unknown> =>
    holding.has(name)
      ? new Promise<Outcome>((resolve) => {
          held.push({ name, resolve });
        })
      : Promise.resolve();

  return {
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
      let done = 0;
      for (const [id, op] of savedApprovals) {
        const entry = ops.get(id);
        if (entry?.phase === "reapproved") {
          savedApprovals.delete(id);
          confirmSaved(op);
          done += 1;
          settled?.(op);
        } else settled?.(op, entry?.continued() ?? new ApiFailure("unavailable"));
      }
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
      if (entry === undefined || entry.phase === "reapproved") return;
      throw entry.continued();
    },
    discardUnverifiable: async (_settings, op) => {
      count("discardUnverifiable", op.operationId);
      await Promise.resolve();
      return false;
    },
    resumeLogouts: async () => {
      const entries = [...savedLogouts];
      count("resumeLogouts", entries.map(([, id]) => id).join(","));
      await waitIfHeld("resumeLogouts");
      // 本物と同じく、アプリごとの切断のロックを待ち、ロックの中で保存を読み直す（`client-logout.ts` の
      // `resumeLogout`）。待つ間に別の呼び出しが片付けていたら、行の状態で照合する。
      return Promise.all(
        entries.map(([client, id]) =>
          withLogoutLock(client, (): Promise<LogoutResumeResult> => {
            if (savedLogouts.get(client) !== id)
              return Promise.resolve({
                client,
                status: rowOf(client)?.session?.state === "logged_out" ? "completed" : "skipped",
              });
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
    logoutClient: (_settings, row) => withLogoutLock(row.client, () => logout(row)),
    restrictClient: (_settings, client, effect, gen) =>
      operate("restrictClient", client, `${effect} gen ${gen}`, () => {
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
      }),
    approveClient: (_settings, client, kind, permissions) =>
      operate("approveClient", client, kind, () => {
        change(client, { permissions: permissions as Permissions });
        return rowOf(client)?.session;
      }),
    unblockClient: (_settings, client, permissions) =>
      operate("unblockClient", client, "", () => {
        change(client, {
          connected: true,
          blocked: false,
          session: session(client, "known", generation(client) + 1),
          ...("signKinds" in permissions
            ? { permissionsV2: permissions }
            : { permissions: permissions }),
        });
      }),
    saveGrant: (_settings, row, next) =>
      operate("saveGrant", row.client, "", (): NarrowResult | "widened" => {
        const narrows = reduces(row.permissionsV2 ?? row.permissions ?? NO_PERMISSIONS, next);
        change(row.client, "signKinds" in next ? { permissionsV2: next } : { permissions: next });
        return narrows ? "reapproved" : "widened";
      }),
    revokeRange: (_settings, row, range) =>
      operate("revokeRange", row.client, `${range.from}-${range.to}`, (): NarrowResult => {
        const v2 = rowOf(row.client)?.permissionsV2;
        if (v2 !== undefined)
          change(row.client, { permissionsV2: { ...v2, legacyKindRanges: [] } });
        return "reapproved";
      }),
    setSignKind: (_settings, row, kind, on) =>
      operate("setSignKind", row.client, `${kind} ${on ? "on" : "off"}`, () => {
        const v2 = rowOf(row.client)?.permissionsV2;
        if (v2 === undefined) return;
        const signKinds = on
          ? [...new Set([...v2.signKinds, kind])]
          : v2.signKinds.filter((value) => value !== kind);
        change(row.client, { permissionsV2: { ...v2, signKinds } });
      }),
    revokeScope: (_settings, client, scope) =>
      operate(
        "revokeScope",
        client,
        "method" in scope ? scope.method : `kind ${scope.signKind}`,
        () => {
          const v2 = rowOf(client)?.permissionsV2;
          if (v2 === undefined) return;
          change(client, {
            permissionsV2:
              "method" in scope
                ? {
                    ...v2,
                    crypto: v2.crypto.filter(
                      (grant) => grant.method !== scope.method || grant.peer !== scope.peer,
                    ),
                  }
                : { ...v2, signKinds: v2.signKinds.filter((kind) => kind !== scope.signKind) },
          });
        },
      ),
  };
}
