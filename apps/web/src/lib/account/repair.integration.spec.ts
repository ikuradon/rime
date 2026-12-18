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
import type { DbSource } from "../storage/index.ts";
import { loadPairingIdentity } from "../storage/index.ts";
import type { Account } from "../ui/account-flow.ts";
import { browser, registerOwner, stubStorage } from "../ui/flow-support.ts";
import { syncMembership } from "../ui/membership.ts";
import { LogStore } from "../sync/store.ts";
import { available, fixtureRecipient, launchDeviceServer } from "./integration-support.ts";
import { devices, KitEnrollment, pairingInvite, type RecipientEnrollment } from "./index.ts";
import { addKit } from "../ui/kit-offer.ts";
import { addQrDevice } from "../ui/qr-offer.ts";
import { startJoining } from "../ui/device-flow.ts";
import type { PermissionLog } from "../sync/types.ts";
import { offerAnchor, RepairAnchorMissing, RepairMovedDuringAdd } from "./offer-anchor.ts";
import { activateReplacementKit, verifySavedKit, type KitWasm } from "./recovery-kit.ts";
import type { RecoveryBrowser } from "./recovery.ts";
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
  type Server,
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

// t489 P3-3: the add that spans the repair goes through the kit page or a QR pairing (one registration per browser,
// so one sender per run).
test.skipIf(!available).each(["kit page", "QR"] as const)(
  "the kit repairs a stopped log through a new browser bound to the round (an add through the %s spans it)",
  async (sender) => {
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
      // t485 P2-1: T の外の X 以前の端末（second）が追加（キットの画面か QR）を始め、ログを P で読んだ後・端末一覧の
      // 取得の前で止まる。
      const spanning = await pausedAdd(server, second, sender);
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

          // 復旧の全体（X・回・N の公開）が終わった後に、止めていた追加を再開する。端末一覧と ticket は復旧の後のもの
          // だが、封の前にログを読み直して H+1 を越え、P 以前のアンカーを封入せず、寄与も送らずに止まる。
          await spanning.resume(nApi);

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

          // t468（C6 F-7）: N のペアリングのアンカーは K から受けた P 以前。N が新しい端末やキットに渡すアンカーは H+1。
          expect(headOf(wasm, identity.anchor).seq).toBeLessThanOrEqual(previous.seq);
          expect(current.snapshot.repair).toEqual(published);
          expect(headOf(wasm, required(current.snapshot.repairAnchor))).toEqual(published);
          expect(headOf(wasm, offerAnchor(wasm, identity.anchor, current.snapshot))).toEqual(
            published,
          );
          // 復旧の後に N が作る新しいキットは、保存したファイルの読み直しで検証できる（前は H+1 で止まった）。
          await replacementFrom(server, wasm, n.opened);

          // T の外の X 以前の端末（second）も、H+1 を越えた後は H+1 を渡す。そこで追加した端末は H+1 の後を読める。
          const crossed = await second.log.catchUp();
          if (crossed.result !== "current") throw new Error(`second: ${crossed.result}`);
          expect(crossed.snapshot.repair).toEqual(published);
          expect(headOf(wasm, second.identity.anchor).seq).toBeLessThan(x.seq);
          expect(headOf(wasm, offerAnchor(wasm, second.identity.anchor, crossed.snapshot))).toEqual(
            published,
          );
          await addsAfterCrossing(server, wasm, second, published);

          // この修正の前に復旧を越えた行（repairAnchor が無い）は、越えられないアンカーを渡さずに止める。
          const store = new LogStore({
            db: webDb,
            origin: server.publicOrigin,
            accountId: identity.accountId,
            deviceKey: n.key.publicKey,
          });
          const saved = required(await store.read());
          delete saved.repairAnchor;
          expect(await store.save(saved.head, saved)).toBe(true);
          const old = await log.catchUp();
          if (old.result !== "current") throw new Error(`old row: ${old.result}`);
          expect(old.snapshot.repair).toEqual(published);
          expect(old.snapshot.repairAnchor).toBeUndefined();
          expect(() => offerAnchor(wasm, identity.anchor, old.snapshot)).toThrow(
            RepairAnchorMissing,
          );
          await withKitRecipient(server, wasm, async (recipient, kitKey) => {
            await expect(n.opened.offerReplacement(recipient.invite())).rejects.toThrow(
              RepairAnchorMissing,
            );
            // 止めたのは offer の前（サーバに新しいキットの登録が無い）。
            const listed = (await devices(nApi)).devices.map((d) => d.device_key);
            expect(listed).not.toContain(kitKey);
          });

          // t485 P3-1: 古い版の読み手が前の repairAnchor を残したまま repair だけを進めた行（head の違うアンカー）も、
          // アンカーが無い行と同じに扱い、同じ拒否で止める。
          const stale = required(await store.read());
          stale.repairAnchor = identity.anchor.slice();
          expect(await store.save(stale.head, stale)).toBe(true);
          const mixed = await log.catchUp();
          if (mixed.result !== "current") throw new Error(`stale row: ${mixed.result}`);
          expect(mixed.snapshot.repair).toEqual(published);
          expect(mixed.snapshot.repairAnchor).toEqual(identity.anchor);
          expect(() => offerAnchor(wasm, identity.anchor, mixed.snapshot)).toThrow(
            RepairAnchorMissing,
          );
          await withKitRecipient(server, wasm, async (recipient, kitKey) => {
            await expect(n.opened.offerReplacement(recipient.invite())).rejects.toThrow(
              RepairAnchorMissing,
            );
            const listed = (await devices(nApi)).devices.map((d) => d.device_key);
            expect(listed).not.toContain(kitKey);
          });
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
  120_000,
);

function headOf(wasm: KitWasm, bytes: Uint8Array): SyncHead {
  const anchor = wasm.TrustAnchor.fromBytes(bytes);
  try {
    return { ...anchor.head };
  } finally {
    anchor.free();
  }
}

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("missing");
  return value;
}

/** 止める追加の受け手：キットの画面のキット、または QR で参加する新しいブラウザ。 */
async function spanRecipient(server: Server, sender: "kit page" | "QR") {
  if (sender === "kit page") {
    const wasm = await kitWasm();
    const key = wasm.DeviceKey.generate();
    const db = tab(freshFactory());
    const recipient = await fixtureRecipient(wasm, db, v2(server, key), key, "recovery_kit");
    return {
      key: key.publicKey,
      add: (account: Account) => addKit(account, recipient.invite(), "Kit"),
      free() {
        recipient.free();
        key.free();
        db.close();
      },
    };
  }
  const joiner = await browser(server);
  const joining = required((await startJoining(joiner)) ?? undefined);
  return {
    key: pairingInvite(joining.invite, server.publicOrigin).device_key,
    add: (account: Account) => addQrDevice(account, joining.invite, "Phone"),
    free() {
      joining.attempt.free();
      joiner.db.close();
    },
  };
}

/**
 * t485 P2-1: `adder` の追加（キットの画面か QR）を始め、最初のログの読取り（P）の後・端末一覧の取得の前で止める。`resume`
 * はその後の復旧を挟んで再開し、封の前の読み直しで止まること（新しい端末やキットの用途が一つも有効にならないこと）を確かめる。
 */
async function pausedAdd(server: Server, adder: Account, sender: "kit page" | "QR") {
  const recipient = await spanRecipient(server, sender);
  let release!: () => void;
  const paused = new Promise<void>((resolve) => {
    release = resolve;
  });
  let reached!: () => void;
  const read = new Promise<void>((resolve) => {
    reached = resolve;
  });
  let first = true;
  const { log } = adder;
  const pausedLog = {
    async catchUp(minimumSeq?: number) {
      const result = await log.catchUp(minimumSeq);
      if (first) {
        first = false;
        reached();
        await paused;
      }
      return result;
    },
    diagnostic: () => log.diagnostic?.(),
  };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the adds read the log only through catchUp
  const held = pausedLog as unknown as PermissionLog;
  const adding: Promise<unknown> = recipient.add({ ...adder, log: held });
  adding.catch(() => {});
  await read;
  return {
    async resume(api: Parameters<typeof devices>[0]) {
      release();
      try {
        await expect(adding).rejects.toThrow(RepairMovedDuringAdd);
        // ticket は取れた（登録中の端末がある）が、どの用途も有効にならない。QR は止まった後に donor の片付けが走る。
        const entry = (await devices(api)).devices.find((d) => d.device_key === recipient.key);
        expect(entry).toBeDefined();
        expect(entry?.state).not.toBe("active");
        expect(entry?.pairs.some((pair) => pair.state === "active")).toBe(false);
      } finally {
        recipient.free();
      }
    },
  };
}

/** キットの受け手（キットの画面の招待）。 */
async function withKitRecipient(
  server: Server,
  wasm: KitWasm,
  use: (recipient: RecipientEnrollment, key: string, db: DbSource) => Promise<void>,
): Promise<void> {
  const key = wasm.DeviceKey.generate();
  const db = tab(freshFactory());
  try {
    const recipient = await fixtureRecipient(wasm, db, v2(server, key), key, "recovery_kit");
    try {
      await use(recipient, key.publicKey, db);
    } finally {
      recipient.free();
    }
  } finally {
    key.free();
    db.close();
  }
}

/** 復旧の後の新しいキット（キットの画面の「復旧済みのブラウザで新しいキットを作成」と同じ順）。保存したファイルを読み直す。 */
function replacementFrom(server: Server, wasm: KitWasm, recovered: RecoveryBrowser) {
  return withKitRecipient(server, wasm, async (recipient, _key, db) => {
    const enrollment = new KitEnrollment(recipient);
    try {
      const publish = await recovered.offerReplacement(recipient.invite());
      await activateReplacementKit(
        wasm,
        db,
        server.publicOrigin,
        enrollment,
        async (bytes) => new Uint8Array(await server.saveKit("replacement-from-n", bytes)),
        publish,
        server.forward,
      );
    } finally {
      enrollment.free();
    }
  });
}

/**
 * T の外の X 以前の端末が H+1 を越えた後に追加した端末とキット（C6 の B2-repro: ホーム画面のアプリが F9 の後に足したキット）は、
 * H+1 のアンカーから読み、最新まで止まらない。
 */
async function addsAfterCrossing(
  server: Server,
  wasm: KitWasm,
  adder: Account,
  published: SyncHead,
) {
  const third = await addSecondBrowser(server, adder);
  try {
    expect(headOf(wasm, third.identity.anchor)).toEqual(published);
    const read = await third.log.catchUp();
    if (read.result !== "current") throw new Error(`third: ${read.result}`);
    expect(read.snapshot.head).toEqual(await headAfter(adder));
    expect(read.snapshot.repair).toEqual(published);
  } finally {
    third.key.free();
  }
  const file = await createKit(server, adder, "kit-from-outside-t.rime");
  await syncMembership(adder);
  const db = tab(freshFactory());
  try {
    // 保存したキットの読み直し（キットの画面の確認と同じ口）。前は H+1 で止まった。
    await verifySavedKit(wasm, db, server.publicOrigin, file, server.forward);
  } finally {
    db.close();
  }
}
