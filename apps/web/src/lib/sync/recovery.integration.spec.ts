import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { devices, recoverySource, type AccountWasm } from "../account/index.ts";
import { RecoveryBrowser } from "../account/recovery.ts";
import {
  available,
  launchDeviceServer,
  type DeviceServer,
} from "../account/integration-support.ts";
import { opId, type ApiClient } from "../api/index.ts";
import { must } from "../storage/test-support.ts";
import { append, dispose, owner } from "./integration-support.ts";
import { assertCarried, consumeAndAllow } from "./recovery-assertions.ts";
import {
  beginRecovery,
  createKit,
  device,
  recover,
  replaceKit,
} from "./recovery.integration-support.ts";

let server: DeviceServer;
beforeAll(async () => {
  if (available) server = await launchDeviceServer(1);
}, 15_000);
afterAll(async () => {
  if (available) await server?.close();
});

async function assertOldPairsUnauthorized(
  api: ApiClient,
  rosterApi: ApiClient,
  wasm: AccountWasm,
  id: string,
) {
  const former = must(device(await devices(rosterApi), must(api.signer).publicKey));
  expect(former.state).toBe("revoked");
  await Promise.all(
    former.pairs.map((pair) =>
      expect(
        api.request("POST", "/v1/enrollments", {
          op_id: opId(),
          spec: {
            kind: "reshare",
            purpose: pair.purpose,
            source_pair: pair.pair_id,
            new_device_key: id,
            new_device_name: "Old pair",
            new_device_kind: "browser",
            known_shares_digest: wasm.knownSharesDigest([]),
          },
        }),
      ).rejects.toMatchObject({ code: "forbidden" }),
    ),
  );
}

async function checkSecondRecovery(
  attempt: Awaited<ReturnType<typeof beginRecovery>>,
  client: string,
  secret: string,
) {
  const newFile = await replaceKit(server, attempt);
  const replacement = await recover(server, newFile);
  try {
    expect(replacement.completed).toBe(true);
    await assertCarried(server, replacement, client, secret);
  } finally {
    replacement.browser.free();
    replacement.web.close();
    newFile.fill(0);
  }
}

async function stageAndRetire(
  attempt: Awaited<ReturnType<typeof beginRecovery>>,
  api: ApiClient,
  kitKey: string,
) {
  const { browser, kit } = attempt;
  await browser.activate({ persist: () => Promise.resolve(true) });
  const capsule = await kit.handoff();
  const changed = capsule.grant.slice();
  changed[changed.length - 1] = must(changed.at(-1)) ^ 1;
  await expect(browser.stage({ ...capsule, grant: changed })).rejects.toThrow(/grant/iu);
  expect(device(await devices(api), kitKey)?.state).toBe("revocation_pending");
  await browser.stage(capsule);
  await kit.retire();
}

test.skipIf(!available)(
  "recovers both saved shares and current policy from a grace-period kit, retires its old pairs, and recovers from the replacement file",
  async () => {
    const original = await owner(server, 0);
    const first = await createKit(server, original);
    const second = await createKit(server, original);
    second.file.fill(0);
    const api = server.signed(original.key);
    const client = original.key.publicKey;
    expect(device(await devices(api), first.key)?.state).toBe("revocation_pending");
    const secret = await consumeAndAllow(original.log, client);
    await append(original.log, {
      kind: "restrict",
      client,
      operationId: opId(),
      effect: { kind: "revoke" },
    });
    const attempt = await beginRecovery(server, first.file);
    const { browser, kit, web, wasm, id } = attempt;
    const old = await recoverySource(wasm, api.origin, first.file, server.forward);
    try {
      await stageAndRetire(attempt, api, first.key);
      browser.free();
      // A fresh receiver can finish publication from its staged transfer after K is gone.
      const reopened = await RecoveryBrowser.open(wasm, web, api.origin, false, server.forward);
      try {
        expect(await reopened.completeIfRevoked()).toBe(true);
        const identity = await assertCarried(server, attempt, client, secret);
        expect(identity.senderKey).toBe(first.key);
        await assertOldPairsUnauthorized(old.api, api, wasm, id);
        await checkSecondRecovery({ ...attempt, browser: reopened }, client, secret);
      } finally {
        reopened.free();
      }
    } finally {
      old.source.key.free();
      kit.free();
      attempt.kitDb.close();
      web.close();
      first.file.fill(0);
      dispose(original);
    }
  },
  30_000,
);
