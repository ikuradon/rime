// oxlint-disable import/max-dependencies, eslint/max-lines-per-function, eslint/max-lines, vitest/no-conditional-in-test, vitest/no-conditional-expect, vitest/require-to-throw-message, eslint/require-await -- Each case builds a real incident; narrowing results is a type guard.
// F9 R-b 直し 1（t352 の高 1〜3・中 4）を本物のサーバで確かめる。
// 高 1: 失効の要求は回に結ぶ。回を変えたら前の要求を使わない。同じ回は保存した要求の再送で確定を照合する。
// 高 2: 停止した端末の照合情報は、同じアカウント・同じ鎖の位置でなければ拒否する。
// 高 3: N が公開の後・保存の前に失われても、保存した回の証拠から H+1 を保存する（R-c 節の試験 14）。
// 中 4: 回の間に予約の期限が来ても、サーバの照会したメンバー版と期限の墓標で公開まで進む。
import { afterEach, expect, test, vi } from "vite-plus/test";
import type { LogRepairControl } from "@rime/api-types";
import { requestUrl } from "./integration-support.ts";
import { opId } from "../api/index.ts";
import { unverifiedLogBasis } from "../sync/log-basis.ts";
import { openPermissionLog } from "../sync/index.ts";
import { RepairUnconfirmed, type RepairPublished } from "../sync/repair-publish.ts";
import { MAX_REPAIR_ENTRIES, repairLimits } from "../sync/repair-diagnosis.ts";
import { freshFactory, rawDb, tab } from "../storage/test-support.ts";
import { MAX_REGISTRATION_MS } from "../storage/writer-source.ts";
import { acquireRegistration, loadPairingIdentity, type Connection } from "../storage/index.ts";
import { loadRepairEvidence, saveRepairEvidence } from "../sync/repair-evidence.ts";
import * as evidenceStore from "../sync/repair-evidence.ts";
import * as storageModule from "../storage/index.ts";
import { browser, registerOwner, stubStorage } from "../ui/flow-support.ts";
import { syncMembership } from "../ui/membership.ts";
import { available, launchDeviceServer } from "./integration-support.ts";
import { devices, recoverySource, revokeDevice } from "./index.ts";
import { RepairKit } from "./repair-kit.ts";
import {
  appendMarked,
  createKit,
  headAfter,
  kitOrigin,
  kitWasm,
  newBrowser,
  v2,
  type Server,
} from "./repair.integration-support.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

interface Incident {
  server: Server;
  owner: Awaited<ReturnType<typeof registerOwner>>;
  file: Uint8Array;
  spare?: Uint8Array & { key?: string };
  previous: Awaited<ReturnType<typeof headAfter>>;
  dbs: Connection[];
  close(): Promise<void>;
}

/** 書き手（オーナー）が X を書いて止まったアカウント。`spare` があれば、回の前に通常の失効を予約したキット。 */
async function incident(spare: "none" | "pending" | "active" = "none"): Promise<Incident> {
  const server = await launchDeviceServer(2, kitOrigin, { RIME_JOB_PROTOCOL: "shared" });
  stubStorage();
  const runtime = { ...(await browser(server)), protocol: 2 as const };
  const owner = await registerOwner(server, 0, runtime);
  const file = await createKit(server, owner, "kit.rime");
  const extra = spare === "none" ? undefined : await createKit(server, owner, "spare.rime");
  await syncMembership(owner);
  if (spare === "pending" && extra?.key !== undefined) {
    expect((await revokeDevice(owner.api, extra.key)).state).toBe("revocation_pending");
    await syncMembership(owner);
  }
  const previous = await headAfter(owner);
  await appendMarked(owner, previous, Uint8Array.of(0x7b));
  const dbs: Connection[] = [runtime.db];
  return {
    server,
    owner,
    file,
    ...(extra === undefined ? {} : { spare: extra }),
    previous,
    dbs,
    async close() {
      owner.key.free();
      for (const opened of dbs) opened.close();
      await server.close();
    },
  };
}

function db(world: Incident): Connection {
  const opened = tab(freshFactory());
  world.dbs.push(opened);
  return opened;
}

/** `/v1/sync/log-repair` の要求の本文を記録する。`drop` が真の要求は、サーバに届けてから応答を捨てる。 */
function controlRecorder(server: Server, drop: (body: LogRepairControl) => boolean = () => false) {
  const sent: LogRepairControl[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    if (requestUrl(input).endsWith("/v1/sync/log-repair") && init?.body instanceof Uint8Array) {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the request body is our own JSON
      const body = JSON.parse(new TextDecoder().decode(init.body)) as LogRepairControl;
      sent.push(body);
      const response = await server.forward(input, init);
      if (drop(body)) throw new TypeError("lost reply");
      return response;
    }
    return server.forward(input, init);
  };
  return { sent, fetcher };
}

async function openKit(world: Incident, storage: Connection, fetcher?: typeof fetch) {
  const opened = await RepairKit.open(
    await kitWasm(),
    storage,
    world.server.publicOrigin,
    world.file,
    fetcher ?? world.server.forward,
    2,
  );
  if (opened.kind !== "failed") throw new Error("expected a diagnosed failure");
  return opened.kit;
}

test.skipIf(!available)(
  "high 1: a new round never reuses the previous round's revoke request",
  async () => {
    const world = await incident();
    try {
      const recorder = controlRecorder(world.server);
      const kit = await openKit(world, db(world), recorder.fetcher);
      try {
        const first = await kit.begin();
        if (first.kind !== "own") throw new Error("expected own round");
        await kit.revoke();
        await kit.cancel(first.round);
        const second = await kit.begin();
        if (second.kind !== "own") throw new Error("expected own round");
        expect(second.round.repair_id).not.toBe(first.round.repair_id);
        expect(second.storedRevoke).toBe(false);
        await kit.revoke();
        const revokes = recorder.sent.filter((body) => body.action === "revoke");
        expect(revokes.at(-1)?.action === "revoke" && revokes.at(-1)?.round.repair_id).toBe(
          second.round.repair_id,
        );
      } finally {
        kit.free();
      }
    } finally {
      await world.close();
    }
  },
  60_000,
);

test.skipIf(!available)(
  "high 1: a reopened kit confirms the same round with the stored request after a lost reply",
  async () => {
    const world = await incident();
    const storage = db(world);
    try {
      const lost = controlRecorder(world.server, (body) => body.action === "revoke");
      const kit = await openKit(world, storage, lost.fetcher);
      try {
        expect((await kit.begin()).kind).toBe("own");
        await expect(kit.revoke()).rejects.toThrow();
      } finally {
        kit.free();
      }
      // 再読み込み（同じキットの保存）。同じ回を照会し、保存した要求の再送で確定を照合する。
      const recorder = controlRecorder(world.server);
      const reopened = await openKit(world, storage, recorder.fetcher);
      try {
        const again = await reopened.begin();
        if (again.kind !== "own") throw new Error("expected own round");
        expect(again.storedRevoke).toBe(true);
        await reopened.revoke();
        const lostRevoke = lost.sent.find((body) => body.action === "revoke");
        const resent = recorder.sent.find((body) => body.action === "revoke");
        expect(resent?.op_id).toBe(lostRevoke?.op_id);
        expect(
          (await reopened.list()).devices.find((d) => d.device_key === world.owner.key.publicKey)
            ?.state,
        ).toBe("revoked");
      } finally {
        reopened.free();
      }
    } finally {
      await world.close();
    }
  },
  60_000,
);

test.skipIf(!available)(
  "high 2: the stopped device's basis must name this account and a head on the same chain",
  async () => {
    const world = await incident();
    try {
      const open = (basis: Parameters<typeof RepairKit.open>[6]) =>
        kitWasm().then((wasm) =>
          RepairKit.open(
            wasm,
            db(world),
            world.server.publicOrigin,
            world.file,
            world.server.forward,
            2,
            basis,
          ),
        );
      const account = world.owner.accountId;
      await expect(open({ accountId: "ab".repeat(32), head: world.previous })).rejects.toBe(
        unverifiedLogBasis,
      );
      await expect(
        open({ accountId: account, head: { seq: world.previous.seq, hash: "cd".repeat(32) } }),
      ).rejects.toBe(unverifiedLogBasis);
      await expect(
        open({ accountId: account, head: { seq: world.previous.seq + 1, hash: "cd".repeat(32) } }),
      ).rejects.toBe(unverifiedLogBasis);
      const accepted = await open({ accountId: account, head: world.previous });
      expect(accepted.kind).toBe("failed");
      if (accepted.kind === "failed") accepted.kit.free();
    } finally {
      await world.close();
    }
  },
  60_000,
);

test.skipIf(!available)(
  "medium 4: a kit deadline that arrives during the round is taken from the server and the round publishes",
  async () => {
    const world = await incident("pending");
    try {
      const kit = await openKit(world, db(world));
      const spare = world.spare?.key;
      if (spare === undefined) throw new Error("no spare kit");
      try {
        const begun = await kit.begin();
        if (begun.kind !== "own") throw new Error("expected own round");
        await kit.revoke();
        const n = await newBrowser(world.server, db(world));
        try {
          await kit.offer(n.opened.recipient());
          await n.opened.activateRepair();
          // 回の開始の秒に予約の期限が来た（既に到来済み。期限は元の時刻で墓標になり、K の受信時刻より前でも数える）。
          world.server.moveKitDeadline(spare, begun.round.expires_at - 30 * 60);
          const capsule = await kit.handoff();
          expect(kit.expiredKits).toEqual([spare]);
          expect(capsule.kits).not.toContain(spare);
          const published = await n.opened.publishRepair(capsule);
          expect(published.seq).toBeGreaterThan(begun.round.range.head.seq);
        } finally {
          n.key.free();
          await n.opened.release();
          n.opened.free();
        }
      } finally {
        kit.free();
      }
    } finally {
      await world.close();
    }
  },
  60_000,
);

test.skipIf(!available)(
  "medium 4: a deadline of a target kit before consent is counted from the server's round",
  async () => {
    const world = await incident("active");
    try {
      // 範囲の中で書いたキット（S）。書いた後に通常の失効を予約する。
      const spare = world.spare;
      if (spare === undefined) throw new Error("no spare kit");
      const wasm = await kitWasm();
      const { api, source } = await recoverySource(
        wasm,
        world.server.publicOrigin,
        spare,
        world.server.forward,
        2,
      );
      const target = source.key.publicKey;
      try {
        await appendMarked(
          { api, key: source.key, accountId: source.accountId },
          await headAfter(world.owner),
          Uint8Array.of(0x7b),
        );
      } finally {
        source.key.free();
      }
      expect((await revokeDevice(world.owner.api, target)).state).toBe("revocation_pending");
      const kit = await openKit(world, db(world));
      try {
        const begun = await kit.begin();
        if (begun.kind !== "own") throw new Error("expected own round");
        expect(kit.targets(await kit.list()).map((entry) => entry.key)).toContain(target);
        // 回の開始の後、同意の前に、対象のキットの予約の期限が来る（サーバはメンバー版を進める）。
        world.server.moveKitDeadline(target, begun.round.expires_at - 30 * 60);
        await kit.revoke();
        expect(
          (await kit.list()).devices.find((device) => device.device_key === target)?.state,
        ).toBe("revoked");
      } finally {
        kit.free();
      }
    } finally {
      await world.close();
    }
  },
  60_000,
);

async function readyBrowser(world: Incident, fetcher: typeof fetch, storage: Connection) {
  const kit = await openKit(world, db(world));
  expect((await kit.begin()).kind).toBe("own");
  await kit.revoke();
  const n = await newBrowser(world.server, storage, fetcher);
  await kit.offer(n.opened.recipient());
  await n.opened.activateRepair();
  return { kit, n, capsule: await kit.handoff() };
}

test.skipIf(!available)(
  "high 3: a new browser lost after the publication saves H+1 from the stored round evidence",
  async () => {
    const world = await incident();
    const storage = db(world);
    try {
      // 公開の要求はサーバに届き、応答は届かない（その後にタブが閉じたのと同じ）。
      const fetcher: typeof fetch = async (input, init) => {
        const response = await world.server.forward(input, init);
        if (init?.method === "POST" && requestUrl(input).endsWith("/v1/sync/epochs"))
          throw new TypeError("lost reply");
        return response;
      };
      const { kit, n, capsule } = await readyBrowser(world, fetcher, storage);
      const key = n.key.publicKey;
      try {
        const error = await n.opened.publishRepair(capsule).catch((cause: unknown) => cause);
        expect(error).toBeInstanceOf(RepairUnconfirmed);
        if (error instanceof RepairUnconfirmed) error.release();
      } finally {
        n.key.free();
        await n.opened.release();
        n.opened.free();
        kit.free();
      }
      expect(await loadRepairEvidence(storage, world.server.publicOrigin, key)).toBeDefined();

      const restarted = await newBrowser(world.server, storage, world.server.forward, false);
      try {
        expect(await restarted.opened.resumeRepair()).toBe("saved");
        expect(await loadRepairEvidence(storage, world.server.publicOrigin, key)).toBeUndefined();
      } finally {
        restarted.key.free();
        await restarted.opened.release();
        restarted.opened.free();
      }
      // 保存の後・証拠の削除の前に止まった再起動も同じ結果になる（証拠を戻して、もう一度開き直す）。
      const lease = await acquireRegistration(storage, {
        kind: "recover",
        origin: world.server.publicOrigin,
        expected: key,
      });
      try {
        await saveRepairEvidence(lease.writer, world.server.publicOrigin, key, {
          round: capsule.round,
          registrations: capsule.registrations,
          kitKey: capsule.kitKey,
          candidate: opId(),
        });
      } finally {
        await lease.end();
      }
      const again = await newBrowser(world.server, storage, world.server.forward, false);
      try {
        expect(await again.opened.resumeRepair()).toBe("saved");
        expect(await again.opened.resumeRepair()).toBe("none");
        const identity = await loadPairingIdentity(storage, world.server.publicOrigin, key);
        if (!identity) throw new Error("no identity");
        const log = openPermissionLog({
          wasm: await kitWasm(),
          api: v2(world.server, again.key),
          db: storage,
          key: again.key,
          accountId: identity.accountId,
          anchor: identity.anchor,
          signerKey: identity.signer.groupKey,
        });
        expect((await log.catchUp()).result).toBe("current");
        expect(
          (await devices(v2(world.server, again.key))).devices.find((d) => d.device_key === key)
            ?.state,
        ).toBe("active");
      } finally {
        again.key.free();
        await again.opened.release();
        again.opened.free();
      }
    } finally {
      await world.close();
    }
  },
  60_000,
);

test.skipIf(!available)(
  "high 3: without H+1 the stored evidence stays and the browser does not claim completion",
  async () => {
    const world = await incident();
    const storage = db(world);
    try {
      // 公開の要求がサーバに届かない。
      const fetcher: typeof fetch = async (input, init) => {
        if (init?.method === "POST" && requestUrl(input).endsWith("/v1/sync/epochs"))
          throw new TypeError("offline");
        return world.server.forward(input, init);
      };
      const { kit, n, capsule } = await readyBrowser(world, fetcher, storage);
      const key = n.key.publicKey;
      try {
        const error = await n.opened.publishRepair(capsule).catch((cause: unknown) => cause);
        expect(error).toBeInstanceOf(RepairUnconfirmed);
        if (error instanceof RepairUnconfirmed) error.release();
      } finally {
        n.key.free();
        await n.opened.release();
        n.opened.free();
        kit.free();
      }
      const restarted = await newBrowser(world.server, storage, world.server.forward, false);
      try {
        expect(await restarted.opened.resumeRepair()).toBe("unpublished");
        expect(await loadRepairEvidence(storage, world.server.publicOrigin, key)).toBeDefined();
      } finally {
        restarted.key.free();
        await restarted.opened.release();
        restarted.opened.free();
      }
    } finally {
      await world.close();
    }
  },
  60_000,
);

// 直し 2（t352-2 の高 1・高 2・中 3）の再現を、本物のサーバで回帰の試験にする。

test.skipIf(!available)(
  "fix 2 high 1: an old screen whose round ended in another tab never starts a new round",
  async () => {
    const world = await incident();
    try {
      const recorder = controlRecorder(world.server);
      const stale = await openKit(world, db(world), recorder.fetcher);
      const other = await openKit(world, db(world));
      try {
        const begun = await stale.begin();
        if (begun.kind !== "own") throw new Error("expected own round");
        const seen = await other.begin();
        if (seen.kind !== "own") throw new Error("expected the same round");
        await other.cancel(seen.round);
        // 古い画面で同意して失効を送ろうとしても、別の回は始まらない。
        await expect(stale.revoke()).rejects.toThrow();
        const begins = recorder.sent.filter((body) => body.action === "begin");
        expect(begins.slice(1).every((body) => body.generation === begun.round.generation)).toBe(
          true,
        );
        expect(recorder.sent.some((body) => body.action === "revoke")).toBe(false);
        expect((await other.list()).repair_target_count).toBeUndefined();
      } finally {
        stale.free();
        other.free();
      }
    } finally {
      await world.close();
    }
  },
  60_000,
);

test.skipIf(!available)(
  "fix 2 high 2: a late cancel cleanup removes only its own round's stored request",
  async () => {
    const world = await incident();
    const shared = db(world);
    try {
      const applied = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const slowCancel: typeof fetch = async (input, init) => {
        const response = await world.server.forward(input, init);
        if (
          requestUrl(input).endsWith("/v1/sync/log-repair") &&
          init?.body instanceof Uint8Array &&
          new TextDecoder().decode(init.body).includes('"action":"cancel"')
        ) {
          applied.resolve();
          await release.promise;
        }
        return response;
      };
      const tabA = await openKit(world, shared, slowCancel);
      const tabB = await openKit(world, shared);
      try {
        const first = await tabA.begin();
        if (first.kind !== "own") throw new Error("expected own round");
        const cancelling = tabA.cancel(first.round);
        await applied.promise;
        // A の中止はサーバで確定し、応答だけが遅れる。その間に B が次の回で同意・失効を保存して確定する。
        const second = await tabB.begin();
        if (second.kind !== "own") throw new Error("expected own round");
        expect(second.round.repair_id).not.toBe(first.round.repair_id);
        await tabB.revoke();
        release.resolve();
        await cancelling;
      } finally {
        tabA.free();
        tabB.free();
      }
      const reopened = await openKit(world, shared);
      try {
        const again = await reopened.begin();
        if (again.kind !== "own") throw new Error("expected own round");
        expect(again.storedRevoke).toBe(true);
        await reopened.revoke();
      } finally {
        reopened.free();
      }
    } finally {
      await world.close();
    }
  },
  60_000,
);

test.skipIf(!available)(
  "fix 2 medium 3: the resume reads only P through H+1 within the range cap",
  async () => {
    const world = await incident();
    const storage = db(world);
    // 本番の上限は 4096。ここでは X〜H（1 件）ちょうどに縮め、H+1 の一件が上限の外でも再開できることを確かめる。
    repairLimits.entries = 1;
    try {
      const fetcher: typeof fetch = async (input, init) => {
        const response = await world.server.forward(input, init);
        if (init?.method === "POST" && requestUrl(input).endsWith("/v1/sync/epochs"))
          throw new TypeError("lost reply");
        return response;
      };
      const { kit, n, capsule } = await readyBrowser(world, fetcher, storage);
      try {
        const error = await n.opened.publishRepair(capsule).catch((cause: unknown) => cause);
        expect(error).toBeInstanceOf(RepairUnconfirmed);
        if (error instanceof RepairUnconfirmed) error.release();
      } finally {
        n.key.free();
        await n.opened.release();
        n.opened.free();
        kit.free();
      }
      const restarted = await newBrowser(world.server, storage, world.server.forward, false);
      try {
        expect(await restarted.opened.resumeRepair()).toBe("saved");
      } finally {
        restarted.key.free();
        await restarted.opened.release();
        restarted.opened.free();
      }
    } finally {
      repairLimits.entries = MAX_REPAIR_ENTRIES;
      await world.close();
    }
  },
  60_000,
);

// 直し 3（最小、ゲート t367）: ゲートの試し probe1・probe2 を回帰の試験にする。

test.skipIf(!available)(
  "fix 3: a request stored for a round cancelled by another kit (L138) is not reused by the next round",
  async () => {
    const world = await incident();
    try {
      const recorder = controlRecorder(world.server);
      const kitA = await openKit(world, db(world), recorder.fetcher);
      const kitB = await openKit(world, db(world));
      try {
        const first = await kitA.begin();
        if (first.kind !== "own") throw new Error("expected own round");
        await kitA.revoke();
        // 別の保存を持つキット（L138 の中止の経路）が回を終える。A の保存した前の回の要求は残る（repair-kit.ts の sameStoredRound が守る）。
        const seen = await kitB.begin();
        expect(seen.round.repair_id).toBe(first.round.repair_id);
        await kitB.cancel(seen.round);
        const second = await kitA.begin();
        if (second.kind !== "own") throw new Error("expected own round");
        expect(second.round.repair_id).not.toBe(first.round.repair_id);
        expect(second.storedRevoke).toBe(false);
        await kitA.revoke();
        const revokes = recorder.sent.filter((body) => body.action === "revoke");
        const last = revokes.at(-1);
        expect(last?.action === "revoke" && last.round.repair_id).toBe(second.round.repair_id);
      } finally {
        kitA.free();
        kitB.free();
      }
    } finally {
      await world.close();
    }
  },
  60_000,
);

test.skipIf(!available)(
  "fix 3: a stored request replayed after another kit cancelled its round is not taken as this round's revocation",
  async () => {
    const world = await incident();
    try {
      let drops = 1;
      const lost = controlRecorder(world.server, (body) => body.action === "revoke" && drops-- > 0);
      const kitA = await openKit(world, db(world), lost.fetcher);
      const kitB = await openKit(world, db(world));
      try {
        const first = await kitA.begin();
        if (first.kind !== "own") throw new Error("expected own round");
        await expect(kitA.revoke()).rejects.toThrow();
        const seen = await kitB.begin();
        expect(seen.round.repair_id).toBe(first.round.repair_id);
        await kitB.cancel(seen.round);
        lost.sent.length = 0;
        // 画面は前の回のまま。再送の保存済みの応答だけで、終わった回の失効を確かめたとしない（失効の後の回の照会が守る）。
        await expect(kitA.revoke()).rejects.toMatchObject({ code: "conflict" });
      } finally {
        kitA.free();
        kitB.free();
      }
    } finally {
      await world.close();
    }
  },
  60_000,
);

// F9 R-b 追補 3（t386）: 公開の結果が不明（503）の後の再送は、同じ回・同じ保存済みの候補で同じ公開の本文を送り直し、
// 新しい候補を作らない（docs/i6-log-repair.md:663,724）。確定を照合したら H+1 を保存してから回の証拠を消す。
for (const applied of [false, true]) {
  test.skipIf(!available)(
    `t386: after a 503 ${applied ? "for an applied publication" : "before the server"}, the resend repeats the same body and candidate and saves H+1`,
    async () => {
      const world = await incident();
      const storage = db(world);
      try {
        const publications: Uint8Array[] = [];
        const afterRefusal: string[] = [];
        const fetcher: typeof fetch = async (input, init) => {
          const path = new URL(requestUrl(input)).pathname;
          if (init?.method === "POST" && publications.length > 0) afterRefusal.push(path);
          if (
            init?.method === "POST" &&
            path === "/v1/sync/epochs" &&
            init.body instanceof Uint8Array
          ) {
            // 送った後に API が本文を消すため、先に写す。
            publications.push(new Uint8Array(init.body));
            if (publications.length === 1) {
              if (applied) await world.server.forward(input, init);
              return Response.json({ error: { code: "unavailable" } }, { status: 503 });
            }
          }
          return world.server.forward(input, init);
        };
        const { kit, n, capsule } = await readyBrowser(world, fetcher, storage);
        const key = n.key.publicKey;
        try {
          const error = await n.opened.publishRepair(capsule).catch((cause: unknown) => cause);
          if (!(error instanceof RepairUnconfirmed))
            throw new TypeError("expected an unconfirmed publication");
          const [first] = publications;
          if (first === undefined) throw new Error("no publication");
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the request body is our own JSON
          const sent = JSON.parse(new TextDecoder().decode(first)) as { candidate: string };
          const evidence = await loadRepairEvidence(storage, world.server.publicOrigin, key);
          expect(evidence?.candidate).toBe(sent.candidate);
          expect(evidence?.round).toEqual(capsule.round);

          const head = await error.retry();
          expect(head.seq).toBe(capsule.round.range.head.seq + 1);
          // 再送は同じ公開の本文（同じ回・同じ保存済みの候補）だけで、部品・封の送り直しも新しい候補も無い。
          expect(publications).toHaveLength(2);
          expect(publications[1]).toEqual(first);
          expect(afterRefusal).toEqual(["/v1/sync/epochs"]);
          expect(await loadRepairEvidence(storage, world.server.publicOrigin, key)).toBeUndefined();
          const identity = await loadPairingIdentity(storage, world.server.publicOrigin, key);
          if (!identity) throw new Error("no identity");
          const log = openPermissionLog({
            wasm: await kitWasm(),
            api: v2(world.server, n.key),
            db: storage,
            key: n.key,
            accountId: identity.accountId,
            anchor: identity.anchor,
            signerKey: identity.signer.groupKey,
          });
          expect((await log.catchUp()).result).toBe("current");
          expect(
            (await devices(v2(world.server, n.key))).devices.find((d) => d.device_key === key)
              ?.state,
          ).toBe("active");
        } finally {
          n.key.free();
          await n.opened.release();
          n.opened.free();
          kit.free();
        }
      } finally {
        await world.close();
      }
    },
    60_000,
  );
}

// 追補 3 の追加（leader の判断）: 保留が登録の書き手の期限（MAX_REGISTRATION_MS の 15 分）より長く続くと、保った
// ブラウザでは同じ公開の要求を送れない。開き直した同じブラウザ（新しいリース）で、保存した回の証拠から
// resumeRepair を行い、H+1 を検証して保存する（画面の「開き直して確かめる」と同じ経路。送り直さない）。
test.skipIf(!available)(
  "t386: after the held browser's registration deadline, reopening saves H+1 from the stored evidence without resending",
  async () => {
    const world = await incident();
    const storage = db(world);
    try {
      const publications: number[] = [];
      const fetcher: typeof fetch = async (input, init) => {
        const path = new URL(requestUrl(input)).pathname;
        if (init?.method === "POST" && path === "/v1/sync/epochs") {
          publications.push(publications.length);
          // 公開はサーバで確定し、応答だけが 503（運用者の解除や照合の後と同じく、ログには H+1 がある）。
          await world.server.forward(input, init);
          return Response.json({ error: { code: "unavailable" } }, { status: 503 });
        }
        return world.server.forward(input, init);
      };
      const { kit, n, capsule } = await readyBrowser(world, fetcher, storage);
      const key = n.key.publicKey;
      try {
        const error = await n.opened.publishRepair(capsule).catch((cause: unknown) => cause);
        if (!(error instanceof RepairUnconfirmed))
          throw new TypeError("expected an unconfirmed publication");
        // 保ったブラウザの登録の期限（実時刻）を過ぎる。リースは自分の期限で止まり、再送は送る前に止まる。
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(Date.now() + MAX_REGISTRATION_MS + 1000);
        const resent = await error.retry().catch((cause: unknown) => cause);
        vi.useRealTimers();
        expect(resent).toMatchObject({ name: "AbortError" });
        expect(n.opened.signal.aborted).toBe(true);
        expect(publications).toHaveLength(1);
        error.release();
      } finally {
        vi.useRealTimers();
        n.key.free();
        await n.opened.release();
        n.opened.free();
        kit.free();
      }
      expect(await loadRepairEvidence(storage, world.server.publicOrigin, key)).toBeDefined();

      const again = await newBrowser(world.server, storage, world.server.forward, false);
      try {
        expect(await again.opened.resumeRepair()).toBe("saved");
        expect(publications).toHaveLength(1);
        expect(await loadRepairEvidence(storage, world.server.publicOrigin, key)).toBeUndefined();
        const identity = await loadPairingIdentity(storage, world.server.publicOrigin, key);
        if (!identity) throw new Error("no identity");
        const log = openPermissionLog({
          wasm: await kitWasm(),
          api: v2(world.server, again.key),
          db: storage,
          key: again.key,
          accountId: identity.accountId,
          anchor: identity.anchor,
          signerKey: identity.signer.groupKey,
        });
        expect((await log.catchUp()).result).toBe("current");
        expect(
          (await devices(v2(world.server, again.key))).devices.find((d) => d.device_key === key)
            ?.state,
        ).toBe("active");
      } finally {
        again.key.free();
        await again.opened.release();
        again.opened.free();
      }
    } finally {
      await world.close();
    }
  },
  60_000,
);

// 直し 1（t387 の高）: H+1 の保存の後の後片付けは「登録の完了 → 回の証拠の削除」の一つの順で行う。どの境目で期限が
// 来ても（リースが止まっても）、証拠が消えて登録の予約だけが残ることはなく、開き直しの resumeRepair が同じ順で
// 片付けを終える。再送の経路と、開き直しの経路の両方で、境目ごとに実時刻を期限の先へ進める。

/** 実時刻を、保ったブラウザの登録の期限の先へ進める（Date だけを偽の時計にする）。 */
function expireLease() {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + MAX_REGISTRATION_MS + 1000);
}

const boundaries = [
  {
    label: "after saving H+1 and before completing the registration",
    settled: false,
    spy: () => {
      const original = storageModule.completeRegistration;
      return vi
        .spyOn(storageModule, "completeRegistration")
        .mockImplementationOnce(async (...args) => {
          expireLease();
          return original(...args);
        });
    },
  },
  {
    label: "after completing the registration and before removing the evidence",
    settled: false,
    spy: () => {
      const original = evidenceStore.removeRepairEvidence;
      return vi
        .spyOn(evidenceStore, "removeRepairEvidence")
        .mockImplementationOnce(async (...args) => {
          expireLease();
          return original(...args);
        });
    },
  },
  {
    label: "after removing the evidence",
    settled: true,
    spy: () => {
      const original = evidenceStore.removeRepairEvidence;
      return vi
        .spyOn(evidenceStore, "removeRepairEvidence")
        .mockImplementationOnce(async (...args) => {
          await original(...args);
          expireLease();
        });
    },
  },
];

/** 後片付けが終わった: 証拠も登録の予約も無く、H+1 を保存した記録が current で、N が active。 */
async function expectSettled(world: Incident, storage: Connection, key: string) {
  expect(await loadRepairEvidence(storage, world.server.publicOrigin, key)).toBeUndefined();
  expect(
    await storageModule.loadRecipientReservation(storage, world.server.publicOrigin),
  ).toBeNull();
  const again = await newBrowser(world.server, storage, world.server.forward, false);
  try {
    const identity = await loadPairingIdentity(storage, world.server.publicOrigin, key);
    if (!identity) throw new Error("no identity");
    const log = openPermissionLog({
      wasm: await kitWasm(),
      api: v2(world.server, again.key),
      db: storage,
      key: again.key,
      accountId: identity.accountId,
      anchor: identity.anchor,
      signerKey: identity.signer.groupKey,
    });
    expect((await log.catchUp()).result).toBe("current");
    expect(
      (await devices(v2(world.server, again.key))).devices.find((d) => d.device_key === key)?.state,
    ).toBe("active");
  } finally {
    again.key.free();
    await again.opened.release();
    again.opened.free();
  }
}

/** 公開は確定し、応答だけが 503。結果が不明なまま保った N と、POST の回数を返す。 */
async function heldAfterLostReply(world: Incident, storage: Connection) {
  let posts = 0;
  const fetcher: typeof fetch = async (input, init) => {
    const response = await world.server.forward(input, init);
    if (init?.method === "POST" && requestUrl(input).endsWith("/v1/sync/epochs") && ++posts === 1)
      return Response.json({ error: { code: "unavailable" } }, { status: 503 });
    return response;
  };
  const ready = await readyBrowser(world, fetcher, storage);
  const error = await ready.n.opened.publishRepair(ready.capsule).catch((cause: unknown) => cause);
  if (!(error instanceof RepairUnconfirmed))
    throw new TypeError("expected an unconfirmed publication");
  return { ...ready, error, posts: () => posts };
}

/** 開き直したブラウザ（新しいリース）で resumeRepair を行う。 */
async function reopenAndResume(world: Incident, storage: Connection, published?: RepairPublished) {
  const again = await newBrowser(world.server, storage, world.server.forward, false);
  try {
    return await again.opened.resumeRepair(published).catch((cause: unknown) => cause);
  } finally {
    vi.useRealTimers();
    vi.restoreAllMocks();
    again.key.free();
    await again.opened.release();
    again.opened.free();
  }
}

for (const boundary of boundaries) {
  test.skipIf(!available)(
    `fix 1 high: a lease ending ${boundary.label} during the resend leaves a reopenable state`,
    async () => {
      const world = await incident();
      const storage = db(world);
      try {
        const { kit, n, error, posts } = await heldAfterLostReply(world, storage);
        const key = n.key.publicKey;
        try {
          boundary.spy();
          const resent = await error.retry().catch((cause: unknown) => cause);
          vi.useRealTimers();
          vi.restoreAllMocks();
          if (boundary.settled) expect(resent).toHaveProperty("seq");
          else expect(resent).toMatchObject({ name: "AbortError" });
          expect(posts()).toBe(2);
        } finally {
          vi.useRealTimers();
          vi.restoreAllMocks();
          error.release();
          n.key.free();
          await n.opened.release();
          n.opened.free();
          kit.free();
        }
        // 途中で止まった場合も、証拠が残り、開き直しで片付けを終える。
        if (!boundary.settled)
          expect(await loadRepairEvidence(storage, world.server.publicOrigin, key)).toBeDefined();
        expect(await reopenAndResume(world, storage)).toBe(boundary.settled ? "none" : "saved");
        expect(posts()).toBe(2);
        await expectSettled(world, storage, key);
      } finally {
        await world.close();
      }
    },
    60_000,
  );

  test.skipIf(!available)(
    `fix 1 high: a lease ending ${boundary.label} while reopening is finished by the next reopening`,
    async () => {
      const world = await incident();
      const storage = db(world);
      try {
        const { kit, n, error } = await heldAfterLostReply(world, storage);
        const key = n.key.publicKey;
        error.release();
        n.key.free();
        await n.opened.release();
        n.opened.free();
        kit.free();
        boundary.spy();
        const first = await reopenAndResume(world, storage);
        if (boundary.settled) expect(first).toBe("saved");
        else {
          expect(first).toMatchObject({ name: "AbortError" });
          expect(await loadRepairEvidence(storage, world.server.publicOrigin, key)).toBeDefined();
          expect(await reopenAndResume(world, storage)).toBe("saved");
        }
        await expectSettled(world, storage, key);
      } finally {
        await world.close();
      }
    },
    60_000,
  );
}

// 直し 2（t387-2 の中）: 証拠の削除の取引が確定した直後（書き手の最後の検査の前）に期限が来ると、再送は AbortError
// でも、H+1 の保存・登録の完了・証拠の削除は終わっている。同じページが保った公開の回と候補を渡した開き直しは、
// 検証済みの記録の H+1 から完了を確かめる。回と候補が無い（または合わない）開き直しは何も断定しない（L73）。
test.skipIf(!available)(
  "fix 2: a deadline right after the evidence deletion commits is confirmed from the saved H+1 of the same round and candidate",
  async () => {
    const world = await incident();
    const storage = db(world);
    try {
      const { kit, n, error, posts } = await heldAfterLostReply(world, storage);
      const key = n.key.publicKey;
      const stored = await loadRepairEvidence(storage, world.server.publicOrigin, key);
      if (stored === undefined) throw new TypeError("expected the stored round evidence");
      const published: RepairPublished = { round: stored.round, candidate: stored.candidate };
      const native = await rawDb(storage);
      const original = evidenceStore.removeRepairEvidence;
      const open = native.transaction.bind(native);
      try {
        vi.spyOn(evidenceStore, "removeRepairEvidence").mockImplementationOnce(async (...args) => {
          const transaction = vi
            .spyOn(native, "transaction")
            .mockImplementationOnce((...txArgs) => {
              const committed = open(...txArgs);
              committed.addEventListener("complete", expireLease, { once: true });
              return committed;
            });
          try {
            await original(...args);
          } finally {
            transaction.mockRestore();
          }
        });
        await expect(error.retry()).rejects.toMatchObject({ name: "AbortError" });
        expect(n.opened.signal.aborted).toBe(true);
      } finally {
        vi.useRealTimers();
        vi.restoreAllMocks();
        error.release();
        n.key.free();
        await n.opened.release();
        n.opened.free();
        kit.free();
      }
      expect(await loadRepairEvidence(storage, world.server.publicOrigin, key)).toBeUndefined();
      // 回と候補を持たない開き直し、別の候補の開き直しは、完了を断定しない。
      expect(await reopenAndResume(world, storage)).toBe("none");
      expect(await reopenAndResume(world, storage, { ...published, candidate: opId() })).toBe(
        "none",
      );
      // The right candidate still does not confirm a checkpoint at the wrong H+1 (L146).
      const { round } = published;
      const displaced = {
        ...round,
        range: { ...round.range, head: { ...round.range.head, seq: round.range.head.seq + 1 } },
      };
      expect(await reopenAndResume(world, storage, { ...published, round: displaced })).toBe(
        "none",
      );
      // 同じ回・同じ候補の H+1 を検証済みの記録で確かめて完了する。
      expect(await reopenAndResume(world, storage, published)).toBe("saved");
      expect(posts()).toBe(2);
      await expectSettled(world, storage, key);
      // 画面に渡すのは、保った公開が持つ同じ回と候補。
      expect(error.published).toEqual(published);
    } finally {
      await world.close();
    }
  },
  60_000,
);
