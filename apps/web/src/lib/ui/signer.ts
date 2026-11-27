import { Signer, type Approval, type ApprovalRequest } from "../signer/index.ts";
import { openAccount, type Account } from "./account-flow.ts";

/** この画面（ページ）で署名器を作る。bunker URI の作成・nostrconnect:// の開始・確認ページの代行に使う。 */
export function pageSigner(
  account: Account,
  approve?: (notice: ApprovalRequest, signal: AbortSignal) => Promise<Approval>,
): Signer {
  const { api, accountId, identity, rt, log } = account;
  return new Signer({
    api,
    accountId,
    userKey: identity.user.groupKey,
    signerKey: identity.signer.groupKey,
    db: rt.db,
    wasm: rt.wasm,
    log,
    ...(approve === undefined ? {} : { approve }),
  });
}

/** 離脱・締め切りの後の release の通信に許す時間（ミリ秒）。 */
export const RELEASE_TIMEOUT_MS = 5000;

/**
 * 確認ページの代行用の通信。`cancel` が abort されたら、進行中の claim・renew・steps は打ち切られ、
 * 新しいジョブの通信も始まらない。リースを放す `/release` だけは、`cancel` のあとでも
 * `releaseMs` を上限に送る（届かなければサーバのリースの満了に任せる）。
 */
export function gatedTransport(
  base: typeof fetch,
  cancel: AbortSignal,
  releaseMs: number = RELEASE_TIMEOUT_MS,
): typeof fetch {
  return (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const signal = url.endsWith("/release") ? AbortSignal.timeout(releaseMs) : cancel;
    return base(input, { ...init, signal });
  };
}

/** 同じ端末・鍵で、通信を {@link gatedTransport} に通したアカウント（権限ログの同期も同じ通信を使う）。 */
export function gatedAccount(account: Account, cancel: AbortSignal): Account {
  const { rt, key, accountId, identity } = account;
  const base = rt.transport ?? globalThis.fetch.bind(globalThis);
  return openAccount({ ...rt, transport: gatedTransport(base, cancel) }, key, accountId, identity);
}
