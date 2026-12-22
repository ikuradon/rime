/**
 * Types shared between the Rime WebApp and `rime-server`.
 *
 * Hand-written to the same shape as the Rust crate `crates/rime-api` (the
 * server's source of truth). The two are kept in step by the fixtures in
 * `packages/api-types/fixtures`: `test/fixtures.test.ts` checks that a typed
 * example of every type (every variant of every union) equals its fixture,
 * and `crates/rime-api/tests/fixtures.rs` checks that Rust parses every
 * fixture with unknown fields refused and writes it back unchanged. Change
 * a type here, in Rust and in the fixture together.
 *
 * Conventions (see `crates/rime-api/src/lib.rs` and `docs/architecture.md`):
 * `snake_case` fields, unions tagged by `kind`, `step` or `type`, optional
 * fields left out (never `null`), lowercase hex for keys and ids, unpadded
 * base64url for `rime-core` messages, Unix seconds for times.
 */

/** Version of the HTTP API; every path starts with `/v1`. */
export const API_VERSION = 1;

export type * from "./encoding.ts";
export * from "./error.ts";
export * from "./server.ts";
export * from "./account.ts";
export * from "./audit.ts";
export * from "./pairing.ts";
export * from "./enrollment.ts";
export * from "./event.ts";
export * from "./job.ts";
export * from "./push.ts";
export * from "./session.ts";
export * from "./sync.ts";
export {
  currentSyncRules,
  isSyncRulesFrom,
  isSyncRulesInSeries,
  knownSyncRules,
  type SyncRules,
} from "./sync-rules.ts";
