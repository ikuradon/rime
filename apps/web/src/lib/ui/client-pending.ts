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
  /** http: StartSessionRequest の結果が未確定。confirm: サーバは受理済みで、ログの確定だけが残る。 */
  stage: "http" | "confirm";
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

export function savePending(settings: ClientSettings, pending: PendingApproval): void {
  pendingStorage(settings).setItem(
    pendingPrefix(settings) + pending.operationId,
    JSON.stringify(pending),
  );
}

/** 自分の操作だけを消す。 */
export function clearPending(settings: ClientSettings, operationId: string): void {
  pendingStorage(settings).removeItem(pendingPrefix(settings) + operationId);
}
