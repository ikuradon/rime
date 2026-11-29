import { Signer, type Approval, type ApprovalRequest } from "../signer/index.ts";
import type { Account } from "./account-flow.ts";

/** この画面（ページ）で署名器を作る。bunker URI の作成・nostrconnect:// の開始に使う（確認ページの代行はしない）。 */
export function pageSigner(
  account: Account,
  approve?: (notice: ApprovalRequest, signal: AbortSignal) => Promise<Approval>,
): Signer {
  const { api, accountId, identity, rt, log, current } = account;
  return new Signer({
    api,
    accountId,
    userKey: identity.user.groupKey,
    signerKey: identity.signer.groupKey,
    db: rt.db,
    wasm: rt.wasm,
    log,
    current,
    ...(approve === undefined ? {} : { approve }),
  });
}
