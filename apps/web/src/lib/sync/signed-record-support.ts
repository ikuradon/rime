import { readFileSync } from "node:fs";
import {
  currentSyncRules,
  type AppendSyncReply,
  type SyncKeyWrap,
  type SyncKeyWraps,
} from "@rime/api-types";
import type { DeviceServer } from "../account/integration-support.ts";
import type { AccountWasm, DeviceKey } from "../account/wasm.ts";
import { opId } from "../api/index.ts";
import type { LogRecord, PermissionSnapshot } from "./types.ts";
import type { EpochKeys, LogRepairWasm } from "./wasm.ts";
import { recordTags } from "./state.ts";
import { encode } from "./wire.ts";

const wasmPackage = new URL("../../../../../crates/rime-wasm/pkg/", import.meta.url);

type TestWasm = LogRepairWasm &
  AccountWasm & {
    initSync(input: { module: Uint8Array }): void;
    wrapKeys(author: DeviceKey, recipient: string, keys: EpochKeys): SyncKeyWrap;
  };

export async function wasmForSync(): Promise<TestWasm> {
  const file = new URL("rime_wasm.js", wasmPackage);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- initialized in launchDeviceServer
  return (await import(file.href)) as TestWasm;
}

export async function initSyncWasm(): Promise<TestWasm> {
  const wasm = await wasmForSync();
  wasm.initSync({ module: readFileSync(new URL("rime_wasm_bg.wasm", wasmPackage)) });
  return wasm;
}

/** A real signed record with a controlled time or a wire version this client cannot write. */
export async function appendRaw(
  server: DeviceServer,
  device: { key: DeviceKey },
  account: string,
  snapshot: PermissionSnapshot,
  value: unknown,
  tagging?: LogRecord,
  createdAt?: number,
): Promise<AppendSyncReply> {
  const api = server.signed(device.key);
  const rules = currentSyncRules();
  const [wasm, { wraps }] = await Promise.all([
    wasmForSync(),
    api.request<SyncKeyWraps>("GET", "/v1/sync/keys/self"),
  ]);
  const wrap = wraps.at(-1);
  if (!wrap) throw new Error("No epoch keys");
  const keys = wasm.openWrap(device.key, account, wrap);
  try {
    const record = wasm.sealRecord(
      device.key,
      keys,
      {
        after: snapshot.head,
        created_at: createdAt ?? api.now(),
        unique_tags: tagging === undefined ? [] : recordTags(keys, tagging),
        ...(api.protocol === rules.api_protocol ? { rules_id: rules.rules_id } : {}),
      },
      encode(value),
    );
    return await api.request("POST", "/v1/sync/records", { op_id: opId(), record });
  } finally {
    keys.free();
  }
}
