export type {
  AppendResult,
  CatchUpResult,
  Collision,
  CurrentRequest,
  IssueSecretResult,
  LogDecision,
  LogRecord,
  Narrowing,
  PermissionLog,
  PermissionSnapshot,
  RequestIdentity,
  RotateResult,
  SyncUnavailable,
  Widening,
} from "./types.ts";

export { openPermissionLog, type PermissionLogOptions } from "./log.ts";
export type { SyncWasm } from "./wasm.ts";
