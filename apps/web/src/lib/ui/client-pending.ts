import type { ClientErrorCode } from "../api/index.ts";
import type { Permissions } from "../policy/index.ts";
import type { PermissionsV2 } from "../sync/types.ts";
import { pendingStorage, type ClientSettings } from "./client-settings.ts";
import type { ShownGrant } from "./kind-grants.ts";

/* 設定からの承認（approve_session）の、中断しても引き継げる保存（同じブラウザの localStorage、非秘密だけ）。 */

/** 中断しても引き継げるように、非秘密の操作だけを保存する。 */
export interface PendingApproval {
  operationId: string;
  client: string;
  expectedGeneration: number;
  kind: "unblock" | "reauthorize";
  permissions: Permissions | PermissionsV2;
  /** 画面に出したときの権限と接続の位置。あれば、仮の記録と確定の両方の追記で照合する。 */
  shown?: ShownGrant;
  /**
   * この操作の仮の記録（approve_session）が確定した位置。確定したかを、ほかの操作の結果（いまの権限の集合）では
   * なく、この位置で確かめる（M2。確定でだけ、接続の位置がこの位置になる）。
   */
  provisionalSeq?: number;
  /**
   * 仮の記録（approve_session）を送ったが、確定したかをログで確かめられなかった（L-a）ときの、送った時点の head の位置。
   * この操作の仮の記録が確定し得るのは、この位置より後だけ（追記は送った時点の head に条件付き）。
   */
  sentAfter?: number;
  /**
   * 仮の記録を送った時点の、検証済みの head（位置と hash）。再開が同じ記録を書いてよいのは、最新のログの head が
   * これと同じとき（同じ位置・同じログ・同じ世代）だけ（t198-2）。無い保存（旧い形）は、同じ位置と証明できない。
   */
  sentHead?: { seq: number; hash: string };
  /** サーバが StartSessionRequest をはっきり拒否したときの理由（cancel の段階で、停止として伝える、N3）。 */
  rejected?: { code: ClientErrorCode; status?: number };
  /**
   * provisional: 仮の記録の追記の結果が分からない（再開で、ログの照合から決める）。
   * http: StartSessionRequest の結果が未確定。confirm: サーバは受理済みで、ログの確定だけが残る。
   * cancel: サーバがはっきり拒否した（この操作は効かない）。仮の記録の取り消し（cancel_session）だけが残る。
   */
  stage: "provisional" | "http" | "confirm" | "cancel";
}

// 操作 ID ごとに別のキーへ保存する。別のタブの操作を上書き・削除しない。
function pendingPrefix(settings: ClientSettings): string {
  return `rime.pending-approval:${settings.accountId}:`;
}

function parsePending(text: string | null): PendingApproval | undefined {
  try {
    const value: unknown = JSON.parse(text ?? "null");
    if (
      value !== null &&
      typeof value === "object" &&
      "operationId" in value &&
      "stage" in value &&
      "client" in value
    ) {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- 自分で書いた形を検査済み
      return value as PendingApproval;
    }
  } catch {
    // 壊れた記録は無いものとして扱う
  }
  return undefined;
}

/** 保存してある中断中の承認すべて。 */
export function loadPending(settings: ClientSettings): PendingApproval[] {
  const storage = pendingStorage(settings);
  const prefix = pendingPrefix(settings);
  const keys = Array.from({ length: storage.length }, (_, index) => storage.key(index)).filter(
    (key): key is string => key?.startsWith(prefix) === true,
  );
  return keys
    .map((key) => parsePending(storage.getItem(key)))
    .filter((entry): entry is PendingApproval => entry !== undefined);
}

/**
 * 保存してある操作と、保存に無い手元の操作（保存が書けなかった、t198-2）。同じ操作は保存のほうを使う。ただし手元の
 * 取消の段階（cancel）は、保存の古い段階より優先する（取消の段階への更新だけが書けなかったとき、開始の要求に戻さない、t198-3）。
 */
export function pendingWith(
  settings: ClientSettings,
  held: readonly PendingApproval[],
): PendingApproval[] {
  const saved = loadPending(settings);
  const cancels = new Map(
    held.filter((op) => op.stage === "cancel").map((op) => [op.operationId, op] as const),
  );
  return [
    ...saved.map((op) => cancels.get(op.operationId) ?? op),
    ...held.filter((op) => !saved.some((entry) => entry.operationId === op.operationId)),
  ];
}

/**
 * 保存する。書けなかった（容量超過など）ら false。保存は再開のための写しで、書けなくても操作は続ける
 * （手元の操作はメモリに持つ。画面は、再読み込みで引き継げないことを伝える、t198-2）。
 */
export function savePending(settings: ClientSettings, pending: PendingApproval): boolean {
  try {
    pendingStorage(settings).setItem(
      pendingPrefix(settings) + pending.operationId,
      JSON.stringify(pending),
    );
    return true;
  } catch {
    return false;
  }
}

/** 自分の操作だけを消す。 */
export function clearPending(settings: ClientSettings, operationId: string): void {
  pendingStorage(settings).removeItem(pendingPrefix(settings) + operationId);
}
