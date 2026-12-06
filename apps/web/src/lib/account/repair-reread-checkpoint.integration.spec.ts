// oxlint-disable import/max-dependencies, eslint/max-lines-per-function, eslint/max-statements, vitest/no-conditional-in-test, vitest/no-conditional-expect, typescript/no-unsafe-type-assertion, oxc/no-map-spread -- One real incident whose X is a checkpoint; narrowing results is a type guard.
// F9 R-c2 直し 1（t373 の高）: X が通常の checkpoint（署名・部品・封は正しく、自分の封で開いた本文が状態の検査で落ちる）
// のときも、K は診断でき、T の外のブラウザと残るキットは公開済みの H+1 を越える。本文は確定の履歴と食い違うので、
// 読取りは行を途中まで変えてから落ちる（P を変えていない複製から作ること、契約の 1 の回帰）。
import { afterEach, expect, test, vi } from "vite-plus/test";
import type { SyncRecords } from "@rime/api-types";
import { ApiClient } from "../api/index.ts";
import { loadPairingIdentity } from "../storage/index.ts";
import { freshFactory, tab } from "../storage/test-support.ts";
import { openPermissionLog } from "../sync/index.ts";
import { readLatest, type RepairTrace } from "../sync/read.ts";
import { emptySharedState } from "../sync/shared-state.ts";
import { emptyState } from "../sync/state.ts";
import { browser, registerOwner, stubStorage } from "../ui/flow-support.ts";
import { syncMembership } from "../ui/membership.ts";
import { available, launchDeviceServer } from "./integration-support.ts";
import { RecoveryBrowser } from "./recovery.ts";
import { RecoveryKit } from "./recovery-kit.ts";
import {
  headOfAnchor,
  reconciledHistory,
  rewriting,
  runRepair,
  savedRow,
} from "./repair-reread.integration-support.ts";
import {
  addSecondBrowser,
  connectClient,
  createKit,
  headAfter,
  kitOrigin,
  kitWasm,
  rotateMarked,
} from "./repair.integration-support.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

test.skipIf(!available)(
  "R-c2 fix 1: an ordinary checkpoint X that fails in its body is diagnosed, and readers cross its H+1",
  async () => {
    const server = await launchDeviceServer(2, kitOrigin, { RIME_JOB_PROTOCOL: "shared" });
    stubStorage();
    const runtime = { ...(await browser(server)), protocol: 2 as const };
    const dbs = [runtime.db];
    const freshDb = () => {
      const db = tab(freshFactory());
      dbs.push(db);
      return db;
    };
    try {
      const wasm = await kitWasm();
      const owner = await registerOwner(server, 0, runtime);
      const second = await addSecondBrowser(server, owner);
      const used = await createKit(server, owner, "used.rime");
      let remaining: Uint8Array = new Uint8Array();
      await syncMembership(owner);
      const clientKey = wasm.DeviceKey.generate();
      const client = clientKey.publicKey;
      clientKey.free();
      await connectClient(owner, client);
      const { jobId, candidate } = await reconciledHistory(server, owner, async () => {
        remaining = await createKit(server, owner, "remaining.rime");
      });
      expect((await second.log.catchUp()).result).toBe("current");
      const previous = await savedRow(second);
      expect(previous.head).toEqual(await headAfter(owner));
      const history = previous.history?.get(jobId);
      if (history === undefined) throw new Error("no confirmed history");

      // X: 正しく署名・封をした通常の checkpoint。本文の確定の履歴が、読み手の履歴と食い違う。
      const body = emptyState();
      const shared = emptySharedState();
      shared.history.set(jobId, { ...history, originSeq: history.originSeq + 1 });
      body.shared = shared;
      const { head: x } = await rotateMarked(owner, previous.head, body);
      expect(await second.log.catchUp()).toEqual({ result: "unavailable", reason: "verification" });
      expect((await savedRow(second)).head).toEqual(previous.head);

      // K が checkpoint の X を診断し、R-b の回で H+1 を公開する。
      const kitDb = freshDb();
      const repaired = await runRepair(server, used, kitDb);
      dbs.push(repaired.n.db);
      // 中 4: N の保存した H+1 も、公開した持ち越しの印の索引を持つ。確定の履歴の記録を N から送り直すと、
      // H+1 を指す tag_taken と元の記録が返る（索引が無いと照合できず止まる）。
      const nIdentity = await loadPairingIdentity(
        repaired.n.db,
        server.publicOrigin,
        repaired.n.key.publicKey,
      );
      if (!nIdentity) throw new Error("no N identity");
      const nLog = openPermissionLog({
        wasm,
        api: new ApiClient(server.publicOrigin, 2, repaired.n.key, server.forward),
        db: repaired.n.db,
        key: repaired.n.key,
        accountId: nIdentity.accountId,
        anchor: nIdentity.anchor,
        signerKey: nIdentity.signer.groupKey,
      });
      const nSnapshot = await nLog.catchUp();
      if (nSnapshot.result !== "current") throw new Error(`N catch-up: ${nSnapshot.result}`);
      const resent = await nLog.appendApproval?.(nSnapshot.snapshot, candidate);
      expect(resent).toMatchObject({ result: "tag_taken", seq: repaired.published.seq });
      if (resent?.result === "tag_taken")
        expect(resent.collision).toMatchObject({ kind: "checkpoint", records: [candidate] });
      repaired.n.key.free();
      expect(repaired.diagnosis.failed).toEqual(x);
      expect(repaired.diagnosis.previous.head).toEqual(previous.head);
      expect(repaired.published.seq).toBe(x.seq + 1);

      // P の行から読むと、X を観測して H+1 を越える。観測に使った P は変えていない複製。
      const trace: RepairTrace = { crossed: [] };
      const copy = structuredClone(previous);
      const reader = {
        wasm,
        api: new ApiClient(server.publicOrigin, 2, second.key, server.forward),
        key: second.key,
        accountId: second.accountId,
        signerKey: second.identity.signer.groupKey,
      };
      await readLatest(reader, copy, 0, undefined, undefined, trace);
      expect(trace.crossed.map((item) => item.head)).toEqual([repaired.published]);
      expect(copy.history?.get(jobId)).toEqual(history);

      // 中 3: 再取得の応答だけ件数を変える。部品を取る前に元の公開情報と照合し、観測を作らない。
      const xPath = `/v1/sync/records/after/${previous.head.seq}`;
      const inflated = rewriting(server, (path, page, count) => {
        if (path !== xPath || count < 2) return page;
        const value = page as SyncRecords;
        return {
          ...value,
          records: value.records.map((entry) =>
            entry.kind === "checkpoint"
              ? { ...entry, checkpoint: { ...entry.checkpoint, part_count: 5 } }
              : entry,
          ),
        };
      });
      const unstable: RepairTrace = { crossed: [] };
      await expect(
        readLatest(
          { ...reader, api: new ApiClient(server.publicOrigin, 2, second.key, inflated.fetcher) },
          structuredClone(previous),
          0,
          undefined,
          undefined,
          unstable,
        ),
      ).rejects.toThrow(/invalid permission log|JSON|Expected/u);
      expect(unstable.stopped?.observed.kind).toBe("unstable");
      expect(unstable.crossed).toEqual([]);
      const parts = inflated.seen.filter((path) =>
        path.startsWith(`/v1/sync/checkpoints/${x.seq}/parts/`),
      );
      expect(parts.filter((path) => !path.endsWith("/parts/0"))).toEqual([]);

      // T の外のブラウザは保存した P から再開する。
      const resumed = await second.log.catchUp();
      if (resumed.result !== "current") throw new Error(`catch-up: ${resumed.result}`);
      expect(resumed.snapshot.head).toEqual(repaired.published);
      expect(resumed.snapshot.shared?.history.get(jobId)?.originSeq).toBe(history.originSeq);

      // 残るキットも X で観測して H+1 を越え、4.7 で新しいブラウザが H+1 のアンカーから受領・公開する。
      const kit = await RecoveryKit.open(
        wasm,
        freshDb(),
        server.publicOrigin,
        remaining,
        server.forward,
        undefined,
        2,
      );
      const web = freshDb();
      const recovered = await RecoveryBrowser.open(
        wasm,
        web,
        server.publicOrigin,
        true,
        server.forward,
        undefined,
        2,
      );
      try {
        const id = recovered.recipient().deviceKey;
        await kit.offer(recovered.recipient());
        await recovered.activate();
        const identity = await loadPairingIdentity(web, server.publicOrigin, id);
        if (!identity) throw new Error("no identity");
        expect(headOfAnchor(wasm, identity.anchor)).toEqual(repaired.published);
        const capsule = await kit.handoff();
        await recovered.stage(capsule);
        await kit.retire(capsule.head);
        expect(await recovered.complete()).toBe(true);
      } finally {
        await recovered.release();
        recovered.free();
        kit.free();
      }
      owner.key.free();
      second.key.free();
    } finally {
      for (const db of dbs) db.close();
      await server.close();
    }
  },
  180_000,
);
