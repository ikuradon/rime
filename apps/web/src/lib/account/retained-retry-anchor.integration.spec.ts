// oxlint-disable import/max-dependencies, eslint/max-lines-per-function, eslint/max-statements, vitest/no-conditional-in-test -- The F9 flow composes a real account, kit, incident, new browser and a retained QR recipient; narrowing results is a type guard, and the variant only inserts the refused attempt.
// t492（#198 の Codex ゲート t490 P2-1）: T の外の X 以前の端末から QR で追加し、user（A）だけが確定した受け手が、F9 の
// 復旧（X、開始、失効、N、公開、終了）の後に保持した A のまま signer（B）だけを受け直す。B の封のアンカーは H+1。受け手が前回の
// A のアンカー（P 以前）を保つと、加わった後の権限ログの読取りが H+1 を越えられずに止まった。ゲートの二つの手順（間に #198 の
// RepairMovedDuringAdd で止まった受け直しを挟む／挟まない）を通す。
import { afterEach, expect, test, vi } from "vite-plus/test";
import type { SyncHead } from "@rime/api-types";
import { freshFactory, tab } from "../storage/test-support.ts";
import { loadPairingIdentity } from "../storage/index.ts";
import { boot, type Account } from "../ui/account-flow.ts";
import { addDevice, pollJoining, startJoining } from "../ui/device-flow.ts";
import { browser, registerOwner, required, stubStorage } from "../ui/flow-support.ts";
import { syncMembership } from "../ui/membership.ts";
import type { PermissionLog } from "../sync/index.ts";
import { available, launchDeviceServer, observePost } from "./integration-support.ts";
import { devices } from "./index.ts";
import { RepairMovedDuringAdd } from "./offer-anchor.ts";
import type { KitWasm } from "./recovery-kit.ts";
import { runRepair } from "./repair-reread.integration-support.ts";
import {
  addSecondBrowser,
  appendMarked,
  createKit,
  headAfter,
  kitOrigin,
  kitWasm,
  type Server,
} from "./repair.integration-support.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

function headOf(wasm: KitWasm, bytes: Uint8Array): SyncHead {
  const anchor = wasm.TrustAnchor.fromBytes(bytes);
  try {
    return { ...anchor.head };
  } finally {
    anchor.free();
  }
}

/**
 * qr-retained.integration.spec.ts の partial と同じ順: A の保存の確かめの応答だけを失い、A はサーバで確定、端末は enrolling。
 * 最初の追加の lease は閉じ、参加する鍵は残す。
 */
async function retainedUser(server: Server, donor: Account) {
  let loseA = true;
  const transport: typeof fetch = observePost(
    "storage_check",
    async ({ send }) => {
      const reply = await send();
      if (loseA) throw new Error("intentionally lost storage response");
      return reply;
    },
    server.forward,
  );
  const runtime = { ...(await browser(server, transport)), protocol: 2 as const };
  runtime.db.close();
  const rt = { ...runtime, db: tab(freshFactory()) };
  const initial = required(await startJoining(rt), "initial invitation");
  const offer = await addDevice(donor, initial.invite, "QR receiver", "browser");
  const candidate = await initial.attempt.prepare();
  await expect(initial.attempt.confirmBrowser("user")).rejects.toMatchObject({ code: "network" });
  loseA = false;
  await initial.attempt.releaseLease();
  await offer.finish();
  const key = initial.attempt.key;
  initial.attempt.free();
  const target = (await devices(donor.api)).devices.find(
    (device) => device.device_key === key.publicKey,
  );
  expect(target?.state).toBe("enrolling");
  expect(
    target?.pairs.filter((pair) => pair.state === "active").map((pair) => pair.purpose),
  ).toEqual(["user"]);
  return { rt, key, candidate };
}

/** F9（読めない X を一つ、K の診断・開始・失効・N・公開・終了）。公開した H+1 を返す。 */
async function repair(server: Server, owner: Account, file: Uint8Array) {
  const before = await owner.log.catchUp();
  if (before.result !== "current") throw new Error("expected a verified P");
  await appendMarked(owner, before.snapshot.head, Uint8Array.of(0x7b));
  const x = await headAfter(owner);
  const kitDb = tab(freshFactory());
  try {
    const run = await runRepair(server, file, kitDb);
    expect(run.diagnosis.failed).toEqual(x);
    expect(run.published.seq).toBe(x.seq + 1);
    run.n.key.free();
    run.n.db.close();
    return run.published;
  } finally {
    kitDb.close();
  }
}

/**
 * repair.integration.spec.ts の pausedAdd と同じ止め方: `adder` の QR の追加を、最初のログの読取り（P）の後で止める。
 * `resume` で再開すると、封の前の読み直しが復旧を見て RepairMovedDuringAdd で止まる。
 */
async function pausedAdd(adder: Account, invite: string) {
  const paused = Promise.withResolvers<void>();
  const read = Promise.withResolvers<void>();
  let first = true;
  const { log } = adder;
  const pausedLog = {
    async catchUp(minimumSeq?: number) {
      const result = await log.catchUp(minimumSeq);
      if (first) {
        first = false;
        read.resolve();
        await paused.promise;
      }
      return result;
    },
    diagnostic: () => log.diagnostic?.(),
  };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the add reads the log only through catchUp
  const held = pausedLog as unknown as PermissionLog;
  const adding = addDevice({ ...adder, log: held }, invite, "B only", "browser");
  adding.catch(() => {});
  await read.promise;
  return async () => {
    paused.resolve();
    await expect(adding).rejects.toThrow(RepairMovedDuringAdd);
  };
}

test.skipIf(!available).each(["without", "after"] as const)(
  "a retained-user QR retry %s a refused attempt across an F9 repair keeps the signer's H+1 anchor and reads the log",
  async (refused) => {
    const server = await launchDeviceServer(2, kitOrigin, { RIME_JOB_PROTOCOL: "shared" });
    stubStorage();
    const runtime = { ...(await browser(server)), protocol: 2 as const };
    try {
      const owner = await registerOwner(server, 0, runtime);
      const second = await addSecondBrowser(server, owner);
      const file = await createKit(server, owner);
      await syncMembership(owner);
      const wasm = await kitWasm();

      // T の外の second が QR で追加し、A だけが確定した受け手。
      const { rt, key, candidate } = await retainedUser(server, second);
      const p = headOf(wasm, candidate.anchor);
      const retry = required(await startJoining(rt, key), "retained invite");
      expect(retry.attempt.retainedUserPair()).toBe(candidate.user.pairId);
      // "after": 保持した受け直しを P の読取りの後で止め、F9 の全体を通してから再開する（#198 の止め方で止まる）。
      const resume = refused === "after" ? await pausedAdd(second, retry.invite) : undefined;
      const published = await repair(server, owner, file);
      await resume?.();
      expect(p.seq).toBeLessThan(published.seq);
      // F9 は A を失効させない（受け手は T の外で enrolling のまま、有効なのは A だけ）。
      const kept = (await devices(second.api)).devices.find((d) => d.device_key === key.publicKey);
      expect(kept?.state).toBe("enrolling");
      expect(
        kept?.pairs.filter((pair) => pair.state === "active").map((pair) => pair.pair_id),
      ).toEqual([candidate.user.pairId]);

      const crossed = await second.log.catchUp();
      if (crossed.result !== "current") throw new Error(`second: ${crossed.result}`);
      expect(crossed.snapshot.repair).toEqual(published);

      try {
        // 同じ保持した招待で、もう一度追加する。
        const offer = await addDevice(second, retry.invite, "B only", "browser");
        let joined;
        try {
          expect(offer.retryingSigner).toBe(true);
          joined = required(await pollJoining(rt, retry.attempt), "active account");
          expect(await offer.completed()).toBe(true);
        } finally {
          await offer.finish();
        }
        const { account } = joined;
        expect(account.identity.user).toEqual(candidate.user);
        expect(account.identity.signer.pairId).not.toBe(candidate.signer.pairId);
        // B の封のアンカー（H+1）を保つ。保存した識別も同じ。
        expect(headOf(wasm, account.identity.anchor)).toEqual(published);
        const stored = required(
          await loadPairingIdentity(rt.db, rt.origin, key.publicKey),
          "stored identity",
        );
        expect(headOf(wasm, stored.anchor)).toEqual(published);
        expect(stored.qr).toBeUndefined();

        await syncMembership(second);
        const latest = await headAfter(second);
        const read = await account.log.catchUp();
        if (read.result !== "current") throw new Error(`joined: ${read.result}`);
        expect(read.snapshot.head).toEqual(latest);
        expect(read.snapshot.repair).toEqual(published);

        // 開き直し（保存した識別から）も同じアカウントで、最新まで読める。
        const reopened = await boot(rt);
        if (reopened.kind !== "ready") throw new Error(`boot: ${reopened.kind}`);
        try {
          expect(headOf(wasm, reopened.account.identity.anchor)).toEqual(published);
          const again = await reopened.account.log.catchUp();
          if (again.result !== "current") throw new Error(`reopened: ${again.result}`);
          expect(again.snapshot.head).toEqual(latest);
        } finally {
          reopened.account.key.free();
        }
      } finally {
        retry.attempt.free();
      }
      // 加わったアカウントの鍵は参加の鍵そのもの。
      key.free();
      rt.db.close();
      owner.key.free();
      second.key.free();
    } finally {
      runtime.db.close();
      await server.close();
    }
  },
  120_000,
);
