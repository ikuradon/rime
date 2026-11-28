import type { Account } from "./account-flow.ts";
import { readAuditFeed, type AuditFeed } from "./audit-feed.ts";
import { snapshotOf } from "./client-settings.ts";
import { heldFromPolicy, type HeldSecurity } from "./audit-view.ts";
import { historyView, type HistoryView } from "./history-view.ts";

/** 履歴の画面が読むもの。読むだけで、書き込み（暗号化ログへの追記、保存）はしない。 */
export interface HistoryLoad {
  sign: HistoryView;
  /** 端末の暗号化ログがすでに持つ、セキュリティの事実・欠落。 */
  held: HeldSecurity;
  /** 署名・暗号の履歴を記録する形式のアカウントか（旧形式は記録がない）。 */
  recorded: boolean;
}

type Reader = Pick<Account, "log" | "api">;

export async function loadHistory(account: Reader): Promise<HistoryLoad> {
  const snapshot = await snapshotOf(account.log);
  return {
    sign: historyView(snapshot.shared, account.api.now()),
    held: heldFromPolicy(snapshot.shared?.policy),
    recorded: snapshot.shared !== undefined,
  };
}

/** サーバの監査フィードを `0` から読み切る（形・連番・順序を確かめる）。 */
export function loadSecurityFeed(account: Pick<Account, "api">): Promise<AuditFeed> {
  return readAuditFeed(account.api);
}
