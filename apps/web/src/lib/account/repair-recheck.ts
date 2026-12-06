// F9 R-b 追補 3（t386）: 公開の結果が不明なまま、保ったブラウザの登録の期限が過ぎた後の確認（L129、L73）。
// 同じ公開の本文は保存していないので送り直さない。新しく開いた同じブラウザ（新しい登録のリース）で、保存した
// 回の証拠から resumeRepair を行い、ログに同じ回・同じ候補の H+1 があれば検証して保存する。
import { ApiFailure } from "../api/index.ts";
import type { RepairPublished } from "../sync/repair-publish.ts";
import { Connection } from "../storage/index.ts";
import { RecoveryBrowser } from "./recovery.ts";
import { loadKitWasm, webOrigin } from "./recovery-runtime.ts";

/** H+1 を保存できたら true。まだ確かめられない（H+1 が無い、503・通信の途絶）なら false。 */
export async function recheckRepair(
  signal: AbortSignal,
  onBlocked: () => void,
  published?: RepairPublished,
): Promise<boolean> {
  const db = new Connection({ onBlocked });
  let recipient: RecoveryBrowser | undefined;
  try {
    const wasm = await loadKitWasm();
    recipient = await RecoveryBrowser.open(wasm, db, webOrigin, false, undefined, signal);
    return (await recipient.resumeRepair(published)) === "saved";
  } catch (cause) {
    if (cause instanceof ApiFailure && (cause.code === "unavailable" || cause.code === "network"))
      return false;
    throw cause;
  } finally {
    // 次の開き直しが自分の前のリースに拒まれないよう、リースの解放（所有の印と Web Lock）を待ってから閉じる（t387 の中）。
    await recipient?.release().catch(() => {});
    recipient?.free();
    db.close();
  }
}
