import { fixtureCreateAccount } from "../account/integration-support.ts";
import type { RecipientEnrollment } from "../account/index.ts";
import { fixtureOfferDevice, fixtureRecipient } from "../account/integration-support.ts";
import type { AppendSyncReply, SyncHead } from "@rime/api-types";
import { KitEnrollment, recoverySource, reshareOperation, storedSource } from "../account/index.ts";
import { initial, type DeviceServer } from "../account/integration-support.ts";
import type { DeviceKey } from "../account/wasm.ts";
import { opId } from "../api/index.ts";
import { freshFactory, seedDevice, seedAccount, tab } from "../storage/test-support.ts";
import type { Connection } from "../storage/index.ts";
import type { Nip46Request, Permissions } from "../policy/index.ts";
import {
  openPermissionLog,
  type LogDecision,
  type PermissionLog,
  type PermissionSnapshot,
} from "./index.ts";

import { wasmForSync } from "./signed-record-support.ts";

type Kind = "browser" | "recovery_kit";

interface Device {
  key: DeviceKey;
  db: Connection;
  anchor: Uint8Array;
  log: PermissionLog;
  reopen(transport?: typeof fetch, db?: Connection): PermissionLog;
}

export async function owner(
  server: DeviceServer,
  index: number,
  factory = freshFactory(),
): Promise<Device & { account: string }> {
  const { wasm, signed } = server;
  const key = wasm.DeviceKey.generate();
  const db = tab(factory);
  const account = await fixtureCreateAccount(
    db,
    signed(key),
    key,
    opId(),
    "Owner",
    server.invite(index),
  );
  await initial(server, key, db, account);
  const trusted = wasm.TrustAnchor.first(account, key.publicKey);
  const anchor = trusted.toBytes();
  trusted.free();
  return { ...(await bind(server, key, db, account, anchor)), account };
}

async function bind(
  server: DeviceServer,
  key: DeviceKey,
  db: Connection,
  accountId: string,
  anchor: Uint8Array,
): Promise<Device> {
  const wasm = await wasmForSync();
  const reopen = (transport?: typeof fetch, storage = db) =>
    openPermissionLog({
      wasm,
      accountId,
      key,
      db: storage,
      anchor,
      api: server.signed(key, transport),
    });
  return { key, db, anchor, log: reopen(), reopen };
}

export async function pair(
  server: DeviceServer,
  account: string,
  source: Device,
  trusted: Uint8Array,
  kind: Kind = "browser",
): Promise<Device> {
  const { wasm, signed } = server;
  const key = wasm.DeviceKey.generate();
  const db = tab(freshFactory());
  const pairing = await fixtureRecipient(wasm, db, signed(key), key, kind);
  try {
    await fixtureOfferDevice(
      wasm,
      source.db,
      signed(source.key),
      storedSource(wasm, source.db, source.key, account, trusted),
      pairing.invite(),
      "New member",
      kind,
      { user: reshareOperation(), signer: reshareOperation() },
    );
    if (kind === "browser") {
      const identity = await pairing.finishBrowser();
      return await bind(server, key, db, account, identity.anchor);
    }
    return await readSavedKit(server, pairing, db);
  } finally {
    pairing.free();
  }
}

async function readSavedKit(
  server: DeviceServer,
  pairing: RecipientEnrollment,
  db: Connection,
): Promise<Device> {
  const kit = new KitEnrollment(pairing);
  try {
    const file = await kit.activate((bytes) => server.saveKit("p6-recovery-kit", bytes));
    try {
      const { source } = await recoverySource(
        server.wasm,
        pairing.api.origin,
        file,
        server.forward,
      );
      pairing.key.free();
      await seedDevice(db, source.key.publicKey, source.key.export());
      await seedAccount(db, source.key.publicKey, source.accountId);
      return await bind(server, source.key, db, source.accountId, source.anchor);
    } finally {
      file.fill(0);
    }
  } finally {
    kit.free();
  }
}

export function dispose(...devices: Device[]): void {
  for (const device of devices) {
    device.db.close();
    device.key.free();
  }
}

export async function current(log: PermissionLog, minimum?: number): Promise<PermissionSnapshot> {
  const result = await log.catchUp(minimum);
  if (result.result !== "current") throw new Error(JSON.stringify(result));
  return result.snapshot;
}

export function decision(
  client: string,
  requestId: string,
  effect?: Extract<LogDecision, { kind: "decision" }>["effect"],
): Extract<LogDecision, { kind: "decision" }> {
  return {
    kind: "decision",
    client,
    requestId,
    requestHash: opId(),
    jobId: opId(),
    decision: { kind: "allow" },
    ...(effect === undefined ? {} : { effect }),
  };
}

export const permissions: Permissions = { methods: ["sign_event"], kinds: [{ from: 1, to: 1 }] };

export const signRequest: Nip46Request = {
  method: "sign_event",
  id: "sign",
  event: { pubkey: "user", kind: 1, created_at: 1, tags: [], content: "" },
};

export async function rotationVersion(log: PermissionLog, key: string): Promise<number> {
  const result = await log.appendDecision(await current(log), decision(key, "rotation-probe"));
  if (result.result !== "rotation_required") throw new Error(JSON.stringify(result));
  return result.member_version;
}

export async function rotate(log: PermissionLog, version: number): Promise<SyncHead> {
  const result = await log.rotateEpoch(version);
  if (result.result !== "published") throw new Error(JSON.stringify(result));
  return result.head;
}

export async function append(
  log: PermissionLog,
  record: LogDecision,
): Promise<Extract<AppendSyncReply, { result: "appended" }>> {
  const result = await log.appendDecision(await current(log), record);
  if (result.result !== "appended") throw new Error(JSON.stringify(result));
  return result;
}
