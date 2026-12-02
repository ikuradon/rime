// oxlint-disable import/max-dependencies, eslint/max-lines-per-function, vitest/no-conditional-in-test, vitest/require-to-throw-message -- Each case builds a real incident; narrowing results is a type guard.
// F9 R-b 追補（t377 の (2)）: N の活性化の間に別のキットの予約の期限が来ると、再共有の確定が用途の一覧の版で 409 になる
// （docs/i6-log-repair.md「N の活性化中の期限」）。同じ回の中で、確定しなかった用途だけを同じ N に再共有し直して続ける。
// 片方の持ち分だけが確定したまま残さず、旧い N の資格・旧い許可を戻さず、固定の期限と期限の墓標を保つ。
import { afterEach, expect, test, vi } from "vite-plus/test";
import type { DeviceList } from "@rime/api-types";
import { ApiFailure } from "../api/index.ts";
import { freshFactory, tab } from "../storage/test-support.ts";
import type { Connection } from "../storage/index.ts";
import { browser, registerOwner, stubStorage } from "../ui/flow-support.ts";
import { syncMembership } from "../ui/membership.ts";
import { available, launchDeviceServer, observePost } from "./integration-support.ts";
import { devices, revokeDevice } from "./index.ts";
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
  spare: string;
  dbs: Connection[];
  close(): Promise<void>;
}

/** 書き手（オーナー）が X を書いて止まったアカウント。`spare` は回の前に通常の失効を予約したキット（T の外）。 */
async function incident(): Promise<Incident> {
  const server = await launchDeviceServer(2, kitOrigin, { RIME_JOB_PROTOCOL: "shared" });
  stubStorage();
  const runtime = { ...(await browser(server)), protocol: 2 as const };
  const owner = await registerOwner(server, 0, runtime);
  const file = await createKit(server, owner, "kit.rime");
  const extra = await createKit(server, owner, "spare.rime");
  await syncMembership(owner);
  const spare = extra.key;
  if (spare === undefined) throw new Error("no spare kit");
  expect((await revokeDevice(owner.api, spare)).state).toBe("revocation_pending");
  await syncMembership(owner);
  await appendMarked(owner, await headAfter(owner), Uint8Array.of(0x7b));
  const dbs: Connection[] = [runtime.db];
  return {
    server,
    owner,
    file,
    spare,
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

async function openKit(world: Incident) {
  const opened = await RepairKit.open(
    await kitWasm(),
    db(world),
    world.server.publicOrigin,
    world.file,
    world.server.forward,
    2,
  );
  if (opened.kind !== "failed") throw new Error("expected a diagnosed failure");
  return opened.kit;
}

/** 期限の墓標がサーバで確定するまで待つ（保守は 1 秒ごと。一覧の読取りでも確定する）。 */
async function expired(kit: RepairKit, key: string): Promise<DeviceList> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- polls the server's maintenance
    const list = await kit.list();
    if (list.devices.find((device) => device.device_key === key)?.state === "revoked") return list;
    // oxlint-disable-next-line eslint/no-await-in-loop -- see above
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 200);
    });
  }
  throw new Error("the kit deadline was not applied");
}

const conflict = (error: unknown) => error instanceof ApiFailure && error.code === "conflict";

for (const moment of ["before the user share", "between the user and signer shares"] as const) {
  test.skipIf(!available)(
    `a kit deadline ${moment} of N's activation continues the same round`,
    async () => {
      const world = await incident();
      const storage = db(world);
      try {
        const kit = await openKit(world);
        try {
          const begun = await kit.begin();
          if (begun.kind !== "own") throw new Error("expected own round");
          await kit.revoke();
          let moved = false;
          const move = () => {
            if (moved) return;
            moved = true;
            world.server.moveKitDeadline(world.spare, begun.round.expires_at - 30 * 60);
          };
          // 二つ目の用途（signer）の保存の確定を送る直前に期限を来させる（user は確定済み）。
          let checks = 0;
          const fetcher =
            moment === "before the user share"
              ? world.server.forward
              : observePost(
                  "storage_check",
                  async (post) => {
                    checks += 1;
                    if (checks === 2) {
                      move();
                      await expired(kit, world.spare);
                    }
                    return post.send();
                  },
                  world.server.forward,
                );
          const n = await newBrowser(world.server, storage, fetcher);
          try {
            await kit.offer(n.opened.recipient());
            if (moment === "before the user share") {
              move();
              await expired(kit, world.spare);
            }
            const failure: unknown = await n.opened
              .activateRepair()
              .catch((error: unknown) => error);
            // 期限の墓標で用途の一覧の版が進み、確定は 409。
            expect(conflict(failure)).toBe(true);

            // 同じ回の継続: N は新しい招待（確定済みの user は残す）を出し、K は確定しなかった用途だけを再共有する。
            const again = await n.opened.restartRepair();
            expect(again.deviceKey).toBe(n.key.publicKey);
            // user が確定していれば残し（retainedUser）、確定していなければ両方を受け直す。
            expect(again.retainedUser === null).toBe(moment === "before the user share");
            await kit.reoffer(again);
            await n.opened.activateRepair();

            const capsule = await kit.handoff();
            // 回の固定の期限は変わらず、期限の墓標は回の照会から採る。
            expect(capsule.round).toEqual(begun.round);
            expect(kit.expiredKits).toEqual([world.spare]);
            expect(capsule.kits).not.toContain(world.spare);
            const published = await n.opened.publishRepair(capsule);
            expect(published.seq).toBeGreaterThan(begun.round.range.head.seq);
            await kit.finish();

            const after = await devices(v2(world.server, n.key));
            const own = after.devices.find((device) => device.device_key === n.key.publicKey);
            expect(own?.state).toBe("active");
            // N の持ち分は各用途に一つだけ（片方だけの確定や、確定しなかった旧い持ち分を残さない）。
            const live = own?.pairs.filter((pair) => pair.state === "active") ?? [];
            expect(live.map((pair) => pair.purpose).toSorted()).toEqual(["signer", "user"]);
            expect(after.devices.find((device) => device.device_key === world.spare)?.state).toBe(
              "revoked",
            );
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
    90_000,
  );
}

test.skipIf(!available)(
  "a round that cannot continue is cancelled: the half-activated N is revoked and a new round publishes",
  async () => {
    const world = await incident();
    try {
      const kit = await openKit(world);
      try {
        const begun = await kit.begin();
        if (begun.kind !== "own") throw new Error("expected own round");
        await kit.revoke();
        let checks = 0;
        const fetcher = observePost(
          "storage_check",
          async (post) => {
            checks += 1;
            if (checks === 2) {
              world.server.moveKitDeadline(world.spare, begun.round.expires_at - 30 * 60);
              await expired(kit, world.spare);
            }
            return post.send();
          },
          world.server.forward,
        );
        const old = await newBrowser(world.server, db(world), fetcher);
        try {
          await kit.offer(old.opened.recipient());
          await expect(old.opened.activateRepair()).rejects.toSatisfy(conflict);
          // 同じ回では続けない（K の上限）。回を中止すると、user だけを確定した N は失効する。
          await kit.cancel(begun.round);
          const list = await kit.list();
          expect(
            list.devices.find((device) => device.device_key === old.key.publicKey)?.state,
          ).toBe("revoked");
          expect(await kit.canRestart(true)).toBe(true);

          // 中止の後の再開: 新しい世代の回、新しい同意、新しい N。旧い N は新しい回に結べない。
          const next = await kit.begin();
          if (next.kind !== "own") throw new Error("expected own round");
          expect(next.round.generation).toBe(begun.round.generation + 1);
          expect(next.storedRevoke).toBe(false);
          await kit.revoke();
          // 旧い N は失効しており、新しい招待を作っても新しい回に結べない。
          await expect(
            old.opened.restartRepair().then((again) => kit.offer(again)),
          ).rejects.toBeInstanceOf(ApiFailure);
          const n = await newBrowser(world.server, db(world));
          try {
            await kit.offer(n.opened.recipient());
            await n.opened.activateRepair();
            const capsule = await kit.handoff();
            expect(capsule.browsers).not.toContain(old.key.publicKey);
            expect(capsule.kits).not.toContain(world.spare);
            const published = await n.opened.publishRepair(capsule);
            expect(published.seq).toBeGreaterThan(next.round.range.head.seq);
            const after = await devices(v2(world.server, n.key));
            const state = (key: string) =>
              after.devices.find((device) => device.device_key === key)?.state;
            expect(state(n.key.publicKey)).toBe("active");
            expect(state(old.key.publicKey)).toBe("revoked");
          } finally {
            n.key.free();
            await n.opened.release();
            n.opened.free();
          }
        } finally {
          old.key.free();
          await old.opened.release();
          old.opened.free();
        }
      } finally {
        kit.free();
      }
    } finally {
      await world.close();
    }
  },
  90_000,
);
