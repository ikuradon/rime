import { expect } from "vite-plus/test";
import { devices, openCurrentDevice, storedSource } from "../account/index.ts";
import type { DeviceServer } from "../account/integration-support.ts";
import { decide } from "../policy/index.ts";
import { loadPairingIdentity } from "../storage/index.ts";
import { must } from "../storage/test-support.ts";
import { openPermissionLog } from "./index.ts";
import {
  append,
  current,
  decision,
  type owner,
  permissions,
  signRequest,
} from "./integration-support.ts";
import { device, type beginRecovery } from "./recovery.integration-support.ts";

export async function consumeAndAllow(log: Awaited<ReturnType<typeof owner>>["log"], key: string) {
  const issued = await log.issueBunkerSecret(await current(log));
  if (issued.result !== "appended") throw new Error(issued.result);
  const connect = {
    ...decision(key, "connect", { kind: "connect", permissions }),
    consumeSecret: issued.secret,
  };
  await append(log, connect);
  await append(log, { kind: "confirm", jobId: connect.jobId });
  expect(decide((await current(log)).clients.get(key), signRequest)).toEqual({ kind: "allow" });
  return issued.secret;
}

export async function assertCarried(
  server: DeviceServer,
  attempt: Awaited<ReturnType<typeof beginRecovery>>,
  client: string,
  secret: string,
) {
  const { wasm, web, id } = attempt;
  const key = await openCurrentDevice(wasm, web);
  try {
    const api = server.signed(key);
    const identity = must(await loadPairingIdentity(web, api.origin, id));
    const roster = await devices(api);
    expect(device(roster, id)).toMatchObject({ kind: "browser", state: "active" });
    const former = must(device(roster, identity.senderKey));
    expect(former.state).toBe("revoked");
    expect(former.pairs.map(({ purpose, state }) => `${purpose}:${state}`).toSorted()).toEqual([
      "signer:revoked",
      "user:revoked",
    ]);
    const source = storedSource(wasm, web, key, identity.accountId, identity.anchor);
    await Promise.all(
      (["user", "signer"] as const).map(async (purpose) => {
        const stored = await source.share(purpose, roster);
        try {
          expect(stored.pairId).toBe(identity[purpose].pairId);
        } finally {
          stored.free();
        }
      }),
    );
    const log = openPermissionLog({
      wasm,
      api,
      db: web,
      key,
      accountId: identity.accountId,
      anchor: identity.anchor,
    });
    await assertPolicy(log, client, secret);
    return identity;
  } finally {
    key.free();
  }
}

async function assertPolicy(
  log: ReturnType<typeof openPermissionLog>,
  client: string,
  secret: string,
) {
  const snapshot = await current(log);
  expect(snapshot.secrets.has(secret)).toBe(false);
  expect(decide(snapshot.clients.get(client), signRequest)).toEqual({
    kind: "deny",
    reason: "method_not_permitted",
  });
  expect(
    await log.appendDecision(snapshot, {
      ...decision(client, "re-use", { kind: "connect", permissions }),
      consumeSecret: secret,
    }),
  ).toEqual({ result: "invalid_secret" });
}
