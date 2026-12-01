// oxlint-disable import/max-dependencies, eslint/max-lines, eslint/max-lines-per-function, vitest/no-conditional-in-test -- The F9 flow composes a real account, kit, incident and new browser; narrowing results is a type guard, not a branch.
// F9 R-b: K の診断・開始・失効・回に結んだ二用途の再共有と、N の検証・公開を本物のサーバで通す。
// L132: 回の中の N は再共有・保存の確かめ・公開鎖の読取り・候補の staging／公開だけを通り、端末一覧・Push の登録・
// 自分の封の照会は公開の確定まで 503 になる。
import { execFileSync } from "node:child_process";
import { createECDH, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { currentSyncRules, type SyncHead, type SyncKeyWraps } from "@rime/api-types";
import { ApiClient, ApiFailure, opId } from "../api/index.ts";
import { openPermissionLog } from "../sync/index.ts";
import { encode } from "../sync/wire.ts";
import { freshFactory, tab } from "../storage/test-support.ts";
import { loadPairingIdentity, type Connection } from "../storage/index.ts";
import { addDevice, pollJoining, startJoining } from "../ui/device-flow.ts";
import { syncMembership } from "../ui/membership.ts";
import type { Account } from "../ui/account-flow.ts";
import { append } from "../ui/client-settings.ts";
import { browser, registerOwner, required, stubStorage } from "../ui/flow-support.ts";
import { settingsOf } from "../ui/session-support.ts";
import { wasmForSync } from "../sync/signed-record-support.ts";
import { available, fixtureRecipient, launchDeviceServer } from "./integration-support.ts";
import { devices, KitEnrollment } from "./index.ts";
import { openCurrentDevice } from "./pairing-state.ts";
import { RecoveryBrowser } from "./recovery.ts";
import type { KitWasm } from "./recovery-kit.ts";
import { RepairKit } from "./repair-kit.ts";

type Server = Awaited<ReturnType<typeof launchDeviceServer>>;
const kitOrigin = "https://kit.rime.example";

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Push の登録の経路を本物の検査の先まで通すための、ループバックの開発用 CA（DER）。 */
function loopbackPushCa(): { file: string; remove(): void } {
  const directory = mkdtempSync(join(tmpdir(), "rime-f9-push-"));
  const pem = join(directory, "ca.pem");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=rime-f9",
      "-keyout",
      join(directory, "key.pem"),
      "-out",
      pem,
    ],
    { stdio: "ignore" },
  );
  const file = join(directory, "ca.der");
  execFileSync("openssl", ["x509", "-in", pem, "-outform", "DER", "-out", file], {
    stdio: "ignore",
  });
  return {
    file,
    remove: () => {
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

function kitWasm(): Promise<KitWasm> {
  return wasmForSync();
}

const v2 = (server: Server, key: Parameters<Server["signed"]>[0]) =>
  new ApiClient(server.publicOrigin, 2, key, server.forward);

async function createKit(server: Server, owner: Account): Promise<Uint8Array> {
  const wasm = await kitWasm();
  const key = wasm.DeviceKey.generate();
  const db = tab(freshFactory());
  const recipient = await fixtureRecipient(wasm, db, v2(server, key), key, "recovery_kit");
  const kit = new KitEnrollment(recipient);
  try {
    const job = await addDevice(owner, recipient.invite(), "Kit", "recovery_kit");
    try {
      const file = await kit.activate((bytes) => server.saveKit("f9-kit.rime", bytes));
      return new Uint8Array(file);
    } finally {
      await job.finish();
    }
  } finally {
    kit.free();
    recipient.free();
    key.free();
    db.close();
  }
}

/** 試験だけの書き手: 現行の規則の印を付けた、公開部は正当で平文が読めない記録（X）と、その後の block。 */
async function appendMarked(owner: Account, after: SyncHead, plaintext: Uint8Array) {
  const wasm = await kitWasm();
  const { wraps } = await owner.api.request<SyncKeyWraps>("GET", "/v1/sync/keys/self");
  const wrap = wraps.at(-1);
  if (!wrap) throw new Error("no epoch keys");
  const keys = wasm.openWrap(owner.key, owner.accountId, wrap);
  try {
    const record = wasm.sealRecord(
      owner.key,
      keys,
      {
        after,
        created_at: owner.api.now(),
        unique_tags: [],
        rules_id: currentSyncRules().rules_id,
      },
      plaintext,
    );
    const reply = await owner.api.request<{ result: string }>("POST", "/v1/sync/records", {
      op_id: opId(),
      record,
    });
    expect(reply.result).toBe("appended");
    return record.header;
  } finally {
    keys.free();
  }
}

async function addSecondBrowser(server: Server, owner: Account): Promise<Account> {
  const second = { ...(await browser(server)), protocol: 2 as const };
  const joining = required(await startJoining(second), "a pairing attempt");
  const offered = await addDevice(owner, joining.invite, "Phone", "browser");
  const joined = required(await pollJoining(second, joining.attempt), "an active second browser");
  await offered.finish();
  await syncMembership(owner);
  return joined.account;
}

/** API 2 の接続（承認・セッションの開始・確定）。復旧の後には戻らないはずの許可。 */
async function connectClient(owner: Account, key: string): Promise<void> {
  const settings = settingsOf(owner);
  const operationId = opId();
  await append(settings, {
    kind: "approve_session",
    client: key,
    operationId,
    expectedGeneration: 0,
    effect: { kind: "reauthorize", permissionsV2: { signKinds: [1], crypto: [] } },
  });
  await settings.api.request("POST", "/v1/sessions", {
    op_id: operationId,
    account_id: settings.accountId,
    client_key: key,
    expected_generation: 0,
  });
  await append(settings, { kind: "confirm_session", operationId });
}

async function headAfter(owner: Account): Promise<SyncHead> {
  const page = await owner.api.request<{ head: SyncHead }>("GET", "/v1/sync/records/after/0");
  return page.head;
}

function expectUnavailable(work: Promise<unknown>) {
  return expect(work).rejects.toSatisfy(
    (error) => error instanceof ApiFailure && error.code === "unavailable",
  );
}

async function newBrowser(server: Server, db: Connection) {
  const wasm = await kitWasm();
  const opened = await RecoveryBrowser.open(
    wasm,
    db,
    server.publicOrigin,
    true,
    server.forward,
    undefined,
    2,
  );
  return { opened, key: await openCurrentDevice(wasm, db) };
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
      const clientKey = (await kitWasm()).DeviceKey.generate();
      const client = clientKey.publicKey;
      clientKey.free();
      await connectClient(owner, client);
      const previous = await headAfter(owner);
      const failed = await appendMarked(owner, previous, Uint8Array.of(0x7b));
      const x = await headAfter(owner);
      expect(x.seq).toBe(failed.seq);
      await appendMarked(
        owner,
        x,
        encode({ kind: "restrict", client, effect: { kind: "block" }, operationId: opId() }),
      );
      const h = await headAfter(owner);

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

          // N の保存した記録は H+1 から通常の読取りで続き、旧い許可を戻さず、読めた block を保つ。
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
          const record = current.snapshot.clients.get(client);
          expect(record?.connected).toBe(false);
          expect(record?.blocked).toBe(true);
          expect(record?.permissions).toEqual({ methods: [], kinds: [] });
          expect(current.snapshot.secrets.size).toBe(0);
        } finally {
          n.key.free();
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
