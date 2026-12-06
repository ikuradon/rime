/**
 * Set the release build flag only after deploying the corresponding readers and stopping
 * the old API 2 Web, SW and kit builds (docs/i6-shared-switch.md §1 and §3).
 */
export function clientMetadataWriterEnabled(protocol: 1 | 2): boolean {
  return protocol === 2 && import.meta.env?.["VITE_RIME_L50_CUTOVER_CONFIRMED"] === "1";
}
