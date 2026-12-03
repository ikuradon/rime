// oxlint-disable import/max-dependencies, eslint/max-lines, eslint/max-lines-per-function, vitest/no-conditional-in-test -- The F9 flow composes a real account, kit, incident and new browser; narrowing results is a type guard, not a branch.
// F9 R-b: K の診断・開始・失効・回に結んだ二用途の再共有と、N の検証・公開を本物のサーバで通す。
// L132: 回の中の N は再共有・保存の確かめ・公開鎖の読取り・候補の staging／公開だけを通り、端末一覧・Push の登録・
// 自分の封の照会は公開の確定まで 503 になる。
import { createECDH, randomBytes } from "node:crypto";
import { afterEach, expect, test, vi } from "vite-plus/test";
import type { SyncHead } from "@rime/api-types";
import { opId } from "../api/index.ts";
import { openPermissionLog } from "../sync/index.ts";
import { freshFactory, tab } from "../storage/test-support.ts";
import { loadPairingIdentity } from "../storage/index.ts";
import type { Account } from "../ui/account-flow.ts";
import { browser, registerOwner, stubStorage } from "../ui/flow-support.ts";
import { syncMembership } from "../ui/membership.ts";
import { available, launchDeviceServer } from "./integration-support.ts";
import { devices } from "./index.ts";
import { RepairKit } from "./repair-kit.ts";
import {
  addSecondBrowser,
  appendMarked,
  connectClient,
  createKit,
  expectUnavailable,
  headAfter,
  kitOrigin,
  kitWasm,
  loopbackPushCa,
  newBrowser,
  v2,
} from "./repair.integration-support.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

async function allowClient(owner: Account) {
  const key = (await kitWasm()).DeviceKey.generate();
  const client = key.publicKey;
  key.free();
  await connectClient(owner, client);
  return client;
}

test.skipIf(!available)(
  "the kit repairs a stopped log through a new browser bound to the round",
  async () => {
    const ca = loopbackPushCa();
    const server = await launchDeviceServer(2, kitOrigin, {
      RIME_JOB_PROTOCOL: "shared",
      RIME_PUSH_DEV_LOOPBACK_CA_FILE: ca.file,
    });
    stubStorage();
    const runtime = { ...(await browser(server)), protocol: 2 as const };
    const kitDb = tab(freshFactory());
    const webDb = tab(freshFactory());
    try {
      const owner = await registerOwner(server, 0, runtime);
      const second = await addSecondBrowser(server, owner);
      const file = await createKit(server, owner);
      await syncMembership(owner);
      const blocked = await allowClient(owner);
      const loggedOut = await allowClient(owner);
      const narrowed = await allowClient(owner);
      const before = await owner.log.catchUp();
      if (before.result !== "current") throw new Error("expected a verified P");
      for (const client of [blocked, loggedOut, narrowed]) {
        expect(before.snapshot.clients.get(client)).toMatchObject({
          connected: true,
          permissions: { methods: ["sign_event"], kinds: [{ from: 1, to: 1 }] },
        });
      }
      const previous = before.snapshot.head;
      const failed = await appendMarked(owner, previous, Uint8Array.of(0x7b));
      const x = await headAfter(owner);
      expect(x.seq).toBe(failed.seq);
      await appendMarked(owner, x, {
        kind: "restrict",
        client: narrowed,
        effect: { kind: "revoke_scope", scope: { signKind: 1 } },
        operationId: opId(),
      });
      await appendMarked(owner, await headAfter(owner), {
        kind: "restrict",
        client: loggedOut,
        effect: { kind: "logout" },
        operationId: opId(),
      });
      await appendMarked(owner, await headAfter(owner), {
        kind: "restrict",
        client: blocked,
        effect: { kind: "block" },
        operationId: opId(),
      });
      const h = await headAfter(owner);
      expect(h.seq).toBe(x.seq + 3);

      const wasm = await kitWasm();
      const opened = await RepairKit.open(
        wasm,
        kitDb,
        server.publicOrigin,
        file,
        server.forward,
        2,
      );
      if (opened.kind !== "failed") throw new Error("expected a diagnosed failure");
      const kit = opened.kit;
      try {
        expect(kit.diagnosis.previous.head).toEqual(previous);
        expect(kit.diagnosis.failed).toEqual(x);
        expect(kit.diagnosis.head).toEqual(h);
        expect(kit.diagnosis.authors).toEqual([owner.key.publicKey]);

        const begun = await kit.begin();
        expect(begun.kind).toBe("own");
        expect(begun.targetCount).toBe(1);
        // 開始通知を受けられない端末も、認証済みの一覧で回と件数を知る。
        expect((await devices(second.api)).repair_target_count).toBe(1);
        const list = await kit.list();
        expect(kit.targets(list)).toEqual([
          { key: owner.key.publicKey, name: "Laptop", kind: "browser", reason: "author" },
        ]);
        await kit.revoke();
        expect(
          (await kit.list()).devices.find((d) => d.device_key === owner.key.publicKey)?.state,
        ).toBe("revoked");

        const n = await newBrowser(server, webDb);
        const nApi = v2(server, n.key);
        try {
          await kit.offer(n.opened.recipient());
          await n.opened.activateRepair();
          // L132 (2): N は公開の確定まで端末一覧・Push の登録・自分の封の照会を使えない。
          await expectUnavailable(devices(nApi));
          await expectUnavailable(
            nApi.request("PUT", "/v1/devices/self/push", {
              subscription: {
                endpoint: "https://127.0.0.1:9/f9-n",
                keys: {
                  p256dh: createECDH("prime256v1").generateKeys().toString("base64url"),
                  auth: randomBytes(16).toString("base64url"),
                },
              },
            }),
          );
          await expectUnavailable(nApi.request("GET", "/v1/sync/keys/self"));
          // 公開鎖の読取りは通る。
          await expect(
            nApi.request<{ head: SyncHead }>("GET", "/v1/sync/records/after/0"),
          ).resolves.toMatchObject({ head: h });

          const capsule = await kit.handoff();
          expect(capsule.browsers).toEqual([second.key.publicKey, n.key.publicKey].toSorted());
          expect(capsule.kits).toEqual([]);
          const published = await n.opened.publishRepair(capsule);
          expect(published.seq).toBe(h.seq + 1);
          await kit.finish();

          const after = await devices(nApi);
          const state = (key: string) => after.devices.find((d) => d.device_key === key)?.state;
          expect(state(n.key.publicKey)).toBe("active");
          expect(state(kit.key)).toBe("revoked");
          expect(state(owner.key.publicKey)).toBe("revoked");
          expect(state(second.key.publicKey)).toBe("active");
          expect(after.repair_target_count).toBeUndefined();

          // H+1 は読めた block を保ち、範囲内の logout と縮小の前に許した用途も再開しない（設計 478–479、734–736）。
          const identity = await loadPairingIdentity(webDb, server.publicOrigin, n.key.publicKey);
          if (!identity) throw new Error("no identity");
          const log = openPermissionLog({
            wasm,
            api: nApi,
            db: webDb,
            key: n.key,
            accountId: identity.accountId,
            anchor: identity.anchor,
            signerKey: identity.signer.groupKey,
          });
          const current = await log.catchUp();
          if (current.result !== "current") throw new Error(`catch-up: ${current.result}`);
          expect(current.snapshot.head).toEqual(published);
          for (const client of [blocked, loggedOut, narrowed]) {
            const record = current.snapshot.clients.get(client);
            expect(record).toMatchObject({
              connected: false,
              blocked: client === blocked,
              permissions: { methods: [], kinds: [] },
            });
          }
          expect(current.snapshot.secrets.size).toBe(0);
        } finally {
          n.key.free();
          await n.opened.release();
          n.opened.free();
        }
      } finally {
        kit.free();
      }
      owner.key.free();
      second.key.free();
    } finally {
      kitDb.close();
      webDb.close();
      runtime.db.close();
      await server.close();
      ca.remove();
    }
  },
  60_000,
);
