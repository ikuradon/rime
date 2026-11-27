import { publishMembership } from "../sync/membership.ts";
import type { Account } from "./account-flow.ts";

/**
 * 端末の組（追加・失効）に合わせて、権限ログの新しい鍵世代を公開する。
 * 新しいアカウントの最初の世代、端末の追加の後（新しい端末に鍵を渡す）、失効の後に呼ぶ。
 * すでに最新なら何も変えない。
 */
export async function syncMembership(account: Account): Promise<void> {
  const { rt, api, key, accountId, identity } = account;
  await publishMembership({
    wasm: rt.wasm,
    api,
    key,
    accountId,
    db: rt.db,
    anchor: identity.anchor,
  });
}
