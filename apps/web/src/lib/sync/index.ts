export type {
  AppendResult,
  CatchUpResult,
  Collision,
  CurrentRequest,
  IssueSecretResult,
  InvalidRequest,
  LogDecision,
  LogRecord,
  Narrowing,
  PermissionLog,
  PermissionSnapshot,
  RequestIdentity,
  RotateResult,
  SessionApproval,
  SyncUnavailable,
  Widening,
} from "./types.ts";

export { openPermissionLog, type PermissionLogOptions } from "./log.ts";
export type { SyncWasm } from "./wasm.ts";

export { forgetPermissionLog, forgetPermissionLogIn, type PermissionLogScope } from "./store.ts";
