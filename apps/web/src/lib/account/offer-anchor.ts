// oxlint-disable eslint/max-classes-per-file -- Both refusals of the sealed anchor stay with its selection rule.
import { sameHead } from "../sync/read.ts";
import type { SyncHead } from "@rime/api-types";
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
 * 確かめた事実だけを言う（L73）。新しい復旧を読んだことと、今回の追加では何も渡さずに止めたことだけ。QR の再試行
 * （保ったユーザー用の後の署名用だけ）では、前の試みのユーザー用は相手にあるので、「今回の追加では」に限る。
 */
export const REPAIR_MOVED_DURING_ADD =
  "追加の途中で、このブラウザが権限ログの新しい復旧を読んだため、今回の追加では相手に何も渡さずに止めました。もう一度追加してください。";

/**
 * 追加を始めたときに選んだアンカーと、登録の ticket を得た後に読み直したログから選ぶアンカーが違う（追加の途中で
 * 新しい復旧を越えた）。選んだアンカーは封入しない（受け手の新しい鍵は、その復旧の世代の封を持たない）。
 */
export class RepairMovedDuringAdd extends Error {
  constructor() {
    super("repair_moved_during_add");
    this.name = "RepairMovedDuringAdd";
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
 * - `repair` がアンカーより後なのに `repairAnchor` が無い行、またはその head が `repair` と違う行は `RepairAnchorMissing`。
 *   越えられないアンカーは渡さない。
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
  if (repairAnchor === undefined || !anchorAt(wasm, repairAnchor, repair))
    throw new RepairAnchorMissing();
  return repairAnchor.slice();
}

/**
 * `bytes` が `repair` の位置のアンカーか。古い版の読み手は、知らない `repairAnchor` を写したまま `repair` だけを進めうる
 * （t485 P3-1）。head の違うアンカーや開けないバイト列は、欄が無い行と同じに扱う（呼び手が `RepairAnchorMissing`）。
 */
function anchorAt(
  wasm: Pick<SyncWasm, "TrustAnchor">,
  bytes: Uint8Array,
  repair: SyncHead,
): boolean {
  let anchor: ReturnType<SyncWasm["TrustAnchor"]["fromBytes"]>;
  try {
    anchor = wasm.TrustAnchor.fromBytes(bytes);
  } catch {
    return false;
  }
  try {
    return sameHead(anchor.head, repair);
  } finally {
    anchor.free();
  }
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

/**
 * 封入の直前の確かめ（t485 P2-1）。ticket を得た後にログを最新まで読み直し、同じ規則（`offerAnchor`）で選び直した
 * アンカーが、追加を始めたときに選んだ `selected` と同じでなければ `RepairMovedDuringAdd`。選び直せない行
 * （`RepairAnchorMissing` など）や止まったログの例外は、そのまま投げる。
 *
 * サーバは復旧の回の間と公開の確定の待ちの間は通常の登録の開始を受けない。ticket を得たなら、それより前に終わった
 * 復旧の H+1 はこの読み直しに現れる。ticket の後に始まった復旧は失効と N の有効化で用途の版を進めるので、その回の失効の時点で
 * まだ有効化されていない登録は有効化できない。X の後・`begin` の前に確定した有効化は拒まれず、その端末とキットは H+1 を越えられない
 * （既知の制限、`docs/i6-log-repair.md` の「X の後・`begin` の前に有効化した端末とキット」）。
 */
export async function confirmOfferAnchor(
  wasm: Pick<SyncWasm, "TrustAnchor">,
  pairing: Uint8Array,
  selected: Uint8Array,
  read: () => Promise<Pick<PermissionSnapshot, "repair" | "repairAnchor">>,
): Promise<void> {
  if (!sameBytes(offerAnchor(wasm, pairing, await read()), selected))
    throw new RepairMovedDuringAdd();
}

/** 一つの追加の、用途ごとの offer が封の前に通る関門。 */
export interface SealGate {
  /** ticket を得た用途が呼ぶ。全ての用途がそろったところで一度だけ確かめ、全員が同じ結果で進むか止まる。 */
  arrive(): Promise<void>;
  /** そろう前に止まった用途が呼ぶ。待っている用途も封をせずに止まる。確かめの後は何もしない。 */
  leave(reason: unknown): void;
}

/**
 * `parties` 個の用途（二用途、または保ったユーザー用の後の署名用だけ）の封の前の関門。どれか一つでも確かめに
 * 落ちれば、どの用途も封をしない（一方だけが古いアンカーで受け付けられることが無い）。
 */
export function sealGate(parties: number, check: () => Promise<void>): SealGate {
  let arrived = 0;
  let settled = false;
  let settle!: { resolve(): void; reject(reason: unknown): void };
  const done = new Promise<void>((resolve, reject) => {
    settle = { resolve, reject };
  });
  // 待つ用途が無いまま止まっても、未処理の拒否にしない。
  done.catch(() => {});
  const finish = (ok: boolean, reason?: unknown) => {
    if (settled) return;
    settled = true;
    if (ok) settle.resolve();
    else settle.reject(reason);
  };
  const run = async () => {
    try {
      await check();
      finish(true);
    } catch (error) {
      finish(false, error);
    }
  };
  return {
    arrive() {
      arrived += 1;
      if (arrived === parties) void run();
      return done;
    },
    leave(reason) {
      finish(false, reason);
    },
  };
}
