import { sameHead } from "../sync/read.ts";
import type { PermissionSnapshot } from "../sync/types.ts";
import type { SyncWasm } from "../sync/wasm.ts";
import { invariant } from "../sync/wire.ts";

/** 確かめた事実だけを言う（L73）。この端末から追加できないことと、別の端末からならできることだけ。 */
export const REPAIR_ANCHOR_MISSING =
  "このブラウザには、復旧の後に追加する端末やキットへ渡す記録の起点が保存されていないため、追加を止めました。別のブラウザから追加してください。";

/**
 * この端末の行は、ペアリングのアンカーより後の復旧（H+1）を越えたが、その位置のアンカーを持たない（`repairAnchor`
 * を保存する前の版で越えた行）。渡せるアンカーが無いので、追加を始めない。
 */
export class RepairAnchorMissing extends Error {
  constructor() {
    super("repair_anchor_missing");
    this.name = "RepairAnchorMissing";
  }
}

/**
 * 新しい端末やキット（キットの画面・QR・復旧の後の新しいキット）に封入するアンカー。呼び手は、この端末の権限ログを
 * 最新まで読んだスナップショットを渡す。
 *
 * - 行の最新の復旧（`repair`）がペアリングのアンカーより後なら、その H+1 のアンカー（`repairAnchor`）。受け手の新しい
 *   鍵は X の世代の封を持たないので、P 以前のアンカーからは H+1 を越えられない（docs/i6-log-repair.md の
 *   「新しい端末とキットに渡すアンカー」）。
 * - そうでなければ（復旧を越えていない、またはアンカーが H+1 かその後）、ペアリングのアンカー（今のまま）。
 * - `repair` がアンカーより後なのに `repairAnchor` が無い行は `RepairAnchorMissing`。越えられないアンカーは渡さない。
 */
export function offerAnchor(
  wasm: Pick<SyncWasm, "TrustAnchor">,
  pairing: Uint8Array,
  log: Pick<PermissionSnapshot, "repair" | "repairAnchor">,
): Uint8Array {
  const { repair, repairAnchor } = log;
  const anchor = wasm.TrustAnchor.fromBytes(pairing);
  let after: boolean;
  try {
    const { head } = anchor;
    after = repair !== undefined && repair.seq > head.seq;
    // 同じ位置の復旧は、このアンカーそのもの（ペアリングのアンカーが H+1）。
    if (repair !== undefined && repair.seq === head.seq) invariant(sameHead(repair, head));
  } finally {
    anchor.free();
  }
  if (!after || repair === undefined) return pairing.slice();
  if (repairAnchor === undefined) throw new RepairAnchorMissing();
  const sealed = wasm.TrustAnchor.fromBytes(repairAnchor);
  try {
    invariant(sameHead(sealed.head, repair));
  } finally {
    sealed.free();
  }
  return repairAnchor.slice();
}
