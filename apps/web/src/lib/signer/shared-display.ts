import type { Nip46Request } from "../policy/index.ts";
import type { ApprovalDisplay } from "../sync/shared-types.ts";
import { claimedMeta, toMeta } from "../ui/client-meta.ts";
import { clientMetadataWriterEnabled } from "./client-metadata-gate.ts";

/** L50 の書き手（I6 PR 2）。既定で無効で、API 2 を明示していても有効にならない（門は client-metadata-gate.ts）。 */
export function sharedClientMetadataWriter(): boolean {
  return clientMetadataWriterEnabled();
}

/**
 * NIP-46 `connect` の申告（名前・URL）を `toMeta` で無害化し、正規の形（`claimedMeta`）で表示に足す。
 * 両方とも値が無ければ表示は変えない（項目を省き、旧い表示と同じ digest のまま）。表示だけに使い、
 * 自動の許可の条件には使わない。
 */
export function withClaimedClient(
  display: ApprovalDisplay,
  request: Nip46Request | undefined,
): ApprovalDisplay {
  const plain = withoutClaimedClient(display);
  if (request?.method !== "connect" || plain.method !== "connect") return plain;
  const claimed = claimedMeta(toMeta(request.metadata?.name, request.metadata?.url));
  return claimed === undefined ? plain : { ...plain, clientMetadata: claimed };
}

function withoutClaimedClient(display: ApprovalDisplay): ApprovalDisplay {
  if (!Object.hasOwn(display, "clientMetadata")) return display;
  const plain = { ...display };
  delete plain.clientMetadata;
  return plain;
}

/**
 * 同じ要求から作れる表示（申告なしの旧い表示と、申告つきの新しい表示）。記録した待ちの digest と照合し、
 * 元の表示で続けるために使う。旧い表示に新しい値を継ぎ足した表示は、旧い digest と一致しないので選ばれない。
 */
export function displayVariants(
  display: ApprovalDisplay,
  request: Nip46Request | undefined,
): ApprovalDisplay[] {
  const plain = withoutClaimedClient(display);
  const claimed = withClaimedClient(plain, request);
  return claimed === plain ? [plain] : [plain, claimed];
}
