/** The ID of this build (`kit.version.name`, set in `vite.config.ts`), or `undefined` where the build sets none. */
declare const RIME_BUILD_ID: string | undefined;

export function buildId(): string | undefined {
  return typeof RIME_BUILD_ID === "string" ? RIME_BUILD_ID : undefined;
}
