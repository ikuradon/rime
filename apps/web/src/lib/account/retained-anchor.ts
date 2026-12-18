import type { SyncHead } from "@rime/api-types";
import { sameHead } from "../sync/read.ts";
import { invalidReply } from "./protocol.ts";
import { wasmCall } from "./wasm.ts";

interface AnchorWasm {
  TrustAnchor: { fromBytes(bytes: Uint8Array): { readonly head: SyncHead; free(): void } };
}

/** The account's wasm module also opens anchors (`TrustAnchor.fromBytes`); AccountWasm does not declare it. */
function readsAnchors(wasm: { TrustAnchor: object }): wasm is AnchorWasm {
  return "fromBytes" in wasm.TrustAnchor && typeof wasm.TrustAnchor.fromBytes === "function";
}

function headOf(wasm: AnchorWasm, bytes: Uint8Array): SyncHead {
  const anchor = wasmCall(() => wasm.TrustAnchor.fromBytes(bytes), "invalid_response");
  try {
    return { ...anchor.head };
  } finally {
    anchor.free();
  }
}

/**
 * 保持した user（A）のまま signer（B）だけを受け直したペアリングが保つアンカー（t492、#198 のゲート t490 の P2-1）。
 *
 * `pinned` は A を受けた前回のペアリングのアンカー（保存した候補）、`sealed` は今回の B の封の中のアンカー。呼び手は、B の封を
 * ピンと同じ送り手・同じアカウント・同じ B の群鍵だと確かめて開いた後でだけ渡す（`RecipientEnrollment` の openBundle と、
 * QR ではピンを持つ wasm のセッション）。どちらのアンカーも同じ送り手が封の中で認証している。後だというだけでは受けない。
 *
 * core が一つのペアリングの二つの封に使う規則（channel.rs の next_anchor）と同じ向きに、先にある方を保つ。ただし同じ規則では
 * ない。core は epoch も比べ、同じ位置ではアンカー全体の一致を求める。ここでは seq と hash だけを比べ、同じ位置なら前回の
 * バイト列を保つ。どちらの比較も、後のアンカーが前回のピンに連なることまでは示さない。
 * - 同じ位置（seq と hash が同じ）なら前回のまま。
 * - B の封の方が後（seq が大きい）なら B の封のもの。間に復旧があれば、送り手は H+1 を封じる（offerAnchor）。前回の
 *   P 以前のアンカーのままだと、加わった後の読取りが H+1 を越えられない。
 * - B の封の方が前なら前回のまま。
 * - 同じ seq で hash が違えば一つの履歴ではないので受けない（invalid_response）。
 */
export function retainedAnchor(
  wasm: { TrustAnchor: object },
  pinned: Uint8Array,
  sealed: Uint8Array,
): Uint8Array {
  if (!readsAnchors(wasm)) invalidReply();
  const kept = headOf(wasm, pinned);
  const offered = headOf(wasm, sealed);
  if (offered.seq > kept.seq) return sealed;
  if (offered.seq === kept.seq && !sameHead(offered, kept)) invalidReply();
  return pinned;
}
