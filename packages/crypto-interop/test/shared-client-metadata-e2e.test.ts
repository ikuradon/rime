/* oxlint-disable import/max-dependencies, eslint/max-lines, eslint/max-lines-per-function -- exercises real devices, relay, WASM and push */
// oxlint-disable vitest/no-conditional-in-test, vitest/no-conditional-expect -- the session fixture opens conditionally like shared-worker-e2e
// L50（I6 PR 2、docs/i6-shared-switch.md §3）: 書き手を有効にするのは、この隔離した試験だけ（製品は既定で無効、PR 4 で
// 有効化）。申告つきの待ちを別の端末が表示・選択し、切替をまたぐ待ちは元の表示で続け、空の申告は旧い digest のまま。
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { setTimeout as delay } from "node:timers/promises";
import { afterAll, expect, test, vi } from "vite-plus/test";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { v2 as nip44 } from "nostr-tools/nip44";
import { SimplePool } from "nostr-tools/pool";
import { devices } from "../../../apps/web/src/lib/account/index.ts";
import { ApiClient } from "../../../apps/web/src/lib/api/index.ts";
import { isRecord } from "../../../apps/web/src/lib/api/error.ts";
import { requestUrl } from "../../../apps/web/src/lib/account/integration-support.ts";
import { Signer } from "../../../apps/web/src/lib/signer/index.ts";
import { Jobs } from "../../../apps/web/src/lib/signer/jobs.ts";
import { sharedClientMetadataWriter } from "../../../apps/web/src/lib/signer/shared-display.ts";
import {
  owner,
  pair,
  current,
  dispose,
  rotate,
  rotationVersion,
} from "../../../apps/web/src/lib/sync/integration-support.ts";
import { displayHash } from "../../../apps/web/src/lib/sync/shared-wire.ts";
import type { ApprovalDisplay } from "../../../apps/web/src/lib/sync/shared-types.ts";
import { openPermissionLog } from "../../../apps/web/src/lib/sync/index.ts";
import { wasmForSync } from "../../../apps/web/src/lib/sync/signed-record-support.ts";
import { shortKey } from "../../../apps/web/src/lib/ui/client-meta.ts";
import { SharedWorker } from "../../../apps/web/src/lib/worker/shared-worker.ts";
import { SharedMailbox } from "../../../apps/web/src/lib/worker/shared-mailbox.ts";
import { SharedLocks } from "../../../apps/web/src/lib/worker/handoff-e2e-locks.ts";
import { NotificationCleanup } from "../../../apps/web/src/lib/worker/notification-cleanup.ts";
import { parsePushMessage } from "../../../apps/web/src/lib/worker/payload.ts";
import { gatedFetch } from "../../../apps/web/src/lib/worker/transport.ts";
import { fenceJob, observeCurrentDevice } from "../../../apps/web/src/lib/storage/index.ts";
import { e2eEnabled, launchSignerFixture } from "./signer-fixture.ts";

const gate = vi.hoisted(() => {
  vi.stubEnv("VITE_RIME_JOB_PROTOCOL", "2");
  return { enabled: false };
});
// The writer gate takes no input in a product build; this isolated test injects its value.
vi.mock("../../../apps/web/src/lib/signer/client-metadata-gate.ts", () => ({
  clientMetadataWriterEnabled: () => gate.enabled,
}));
afterAll(() => {
  vi.unstubAllEnvs();
});

function useWriter(enabled: boolean): void {
  gate.enabled = enabled;
  expect(sharedClientMetadataWriter()).toBe(enabled);
}

test.skipIf(!e2eEnabled)(
  "L50: another device shows and selects the claimed display; a wait across the switch keeps its original display and digest",
  async () => {
    // 既定では無効（API 2 を明示していても）。
    expect(sharedClientMetadataWriter()).toBe(false);
    const fixture = await launchSignerFixture(true, "shared");
    const trusted = getCACertificates("default");
    setDefaultCACertificates([...trusted, fixture.ca]);
    const pool = new SimplePool({ enablePing: false });
    const { server } = fixture;
    const d1 = await owner(server, 0);
    await rotate(d1.log, await rotationVersion(d1.log, d1.key.publicKey));
    const local = await pair(server, d1.account, d1, (await current(d1.log)).anchor);
    const issues: unknown[] = [];
    // Jobs whose next authorize step fails after the decision was appended (finding 1 of t291).
    const interruptAuthorize = new Set<string>();
    const transport: typeof fetch = (input, init) => {
      const target = new URL(requestUrl(input)).pathname;
      const body: unknown =
        init?.body instanceof Uint8Array
          ? JSON.parse(new TextDecoder().decode(init.body))
          : undefined;
      const job = [...interruptAuthorize].find((id) => target.includes(id));
      if (job !== undefined && isRecord(body) && body["step"] === "authorize") {
        interruptAuthorize.delete(job);
        return Promise.resolve(Response.json({ error: { code: "lease_lost" } }, { status: 409 }));
      }
      return fetch(input, init);
    };
    try {
      await rotate(d1.log, await rotationVersion(d1.log, d1.key.publicKey));
      const { signer_key: signerKey, user_key: userKey } = await devices(server.signed(d1.key));
      const wasm = await wasmForSync();
      const journal = new Map<string, Response>();
      const notifier = new NotificationCleanup(
        { getNotifications: () => Promise.resolve([]), showNotification: () => Promise.resolve() },
        {
          has: () => Promise.resolve(journal.size > 0),
          open: () =>
            Promise.resolve({
              keys: () => Promise.resolve([...journal.keys()].map((url) => new Request(url))),
              match: (url) => Promise.resolve(journal.get(url)),
              put: (url, response) => {
                journal.set(url, response);
                return Promise.resolve();
              },
              delete: (url) => Promise.resolve(journal.delete(url)),
            }),
        },
        server.publicOrigin,
      );
      const makeWorker = (device: typeof local) => {
        const locks = new SharedLocks();
        return new SharedWorker({
          db: device.db,
          origin: server.publicOrigin,
          locks,
          notifier,
          syncClock: () => Promise.resolve(true),
          changed: () => Promise.resolve(),
          report: (_where, error) => {
            issues.push(error);
          },
          open: async (signal, releaseSignal, release, writer) => {
            const ref = await observeCurrentDevice(
              device.db,
              server.publicOrigin,
              { key: device.key.publicKey, account: d1.account },
              signal,
            );
            if (
              ref === undefined ||
              (writer !== undefined && !(await fenceJob(device.db, writer, ref, signal)))
            )
              return null;
            const api = server.signed(
              device.key,
              gatedFetch(signal, releaseSignal, transport, release),
            );
            const log = openPermissionLog({
              wasm,
              api,
              db: device.db,
              accountId: d1.account,
              signerKey,
              key: device.key,
              anchor: device.anchor,
              signal,
              current: ref,
              ...(writer === undefined ? {} : { jobWriter: writer }),
            });
            const signer = new Signer({
              api,
              accountId: d1.account,
              userKey,
              signerKey,
              db: device.db,
              wasm: fixture.wasm,
              log,
              ...(writer === undefined ? {} : { jobWriter: writer }),
            });
            return {
              account: d1.account,
              device: device.key.publicKey,
              jobs: new Jobs(api),
              log,
              ...(writer === undefined ? {} : { writer }),
              run: (outcome) => signer.handleShared(outcome),
              close() {},
            };
          },
        });
      };
      const worker = makeWorker(d1);
      const backup = makeWorker(local);
      const pageApi = new ApiClient(server.publicOrigin, 2, d1.key, undefined, server.address);
      const jobs = new Jobs(pageApi);
      const d1Box = new SharedMailbox(d1.db);
      const d2Box = new SharedMailbox(local.db);
      const arrivals = new Map<string, Promise<void>>();
      await fixture.push.subscribe(server.signed(d1.key), (value) => {
        const push = parsePushMessage(value);
        if (push?.type !== "job" || arrivals.has(push.job_id)) return Promise.resolve();
        const operation = worker.push(push);
        arrivals.set(push.job_id, operation);
        return operation;
      });
      await delay(1100);

      const connect = async (id: string, metadata: Record<string, string> | undefined) => {
        const issued = await d1.log.issueBunkerSecret(await current(d1.log));
        if (issued.result !== "appended") throw new Error("Missing bunker secret");
        const sender = generateSecretKey();
        const params = [
          signerKey,
          issued.secret,
          "",
          ...(metadata ? [JSON.stringify(metadata)] : []),
        ];
        const seen = new Set(arrivals.keys());
        const content = nip44.encrypt(
          JSON.stringify({ id, method: "connect", params }),
          nip44.utils.getConversationKey(sender, signerKey),
        );
        await Promise.any(
          pool.publish(
            [fixture.builtin],
            finalizeEvent(
              {
                kind: 24133,
                tags: [["p", signerKey]],
                created_at: Math.floor(Date.now() / 1000),
                content,
              },
              sender,
            ),
          ),
        );
        const next = () => [...arrivals.keys()].find((job) => !seen.has(job));
        await expect.poll(next, { timeout: 8000 }).toBeDefined();
        const job = next();
        if (job === undefined) throw new Error("No delivery");
        await arrivals.get(job);
        expect(await jobs.outcome(job)).toMatchObject({ state: "awaiting_approval" });
        await backup.tick(d1.account);
        const ids = { account: d1.account, job };
        const rows = {
          mine: await d1Box.read({ ...ids, device: d1.key.publicKey }),
          theirs: await d2Box.read({ ...ids, device: local.key.publicKey }),
        };
        return { job, app: getPublicKey(sender), ...rows };
      };
      const finish = async (job: string) => {
        await Promise.all([worker.resume(d1.account, job), backup.resume(d1.account, job)]);
        await backup.tick(d1.account);
        const snapshot = await current(d1.log);
        const choice = [...(snapshot.shared?.choices.values() ?? [])].find(
          ({ record }) => record.jobId === job,
        );
        const history = [...(snapshot.shared?.historyCandidates.values() ?? [])].filter(
          ({ record }) => record.jobId === job,
        );
        return { outcome: await jobs.outcome(job), choice, history };
      };

      // 1. 新しい待ち: 申告は無害化して、新しい表示の digest で束縛する。別の端末が同じ表示を出して選ぶ。
      //    選ぶ前に書き手を止めても（後退ではなく、読み手だけの端末）、記録した表示で続ける。
      useWriter(true);
      const first = await connect("claimed", {
        name: " Example\u202E   Notes ",
        url: "https://Notes.Example:443/app?x=1",
        image: "https://notes.example/icon.png",
      });
      const claimed: ApprovalDisplay = {
        appName: shortKey(first.app),
        method: "connect",
        clientMetadata: { name: "Example Notes", host: "notes.example" },
      };
      expect(first.theirs).toMatchObject({ display: claimed, digest: displayHash(claimed) });
      expect(first.mine).toMatchObject({ display: claimed, digest: displayHash(claimed) });
      useWriter(false);
      if (first.theirs === undefined) throw new Error("Missing projection on the other device");
      await expect(
        d2Box.submit(first.theirs, { action: "once", template: "minimal" }, pageApi.now()),
      ).resolves.toBe(true);
      const firstDone = await finish(first.job);
      expect(firstDone.outcome).toMatchObject({ state: "completed", session_applied: true });
      expect(firstDone.choice?.record.displayHash).toBe(displayHash(claimed));
      expect(firstDone.choice?.author).toBe(local.key.publicKey);
      expect(firstDone.history.map(({ record }) => record.display)).toEqual([claimed]);

      // 2. 切替の前の待ち（申告を持たない旧い表示）: 書き手を有効にした後も、元の表示と digest で照合し、
      //    新しい値を継ぎ足さない。履歴も元の表示のまま。
      const second = await connect("before-switch", {
        name: "Old Wait",
        url: "https://old.example",
      });
      const before: ApprovalDisplay = { appName: shortKey(second.app), method: "connect" };
      expect(second.mine).toMatchObject({ display: before, digest: displayHash(before) });
      useWriter(true);
      if (second.mine === undefined) throw new Error("Missing projection");
      await expect(
        d1Box.submit(second.mine, { action: "once", template: "minimal" }, pageApi.now()),
      ).resolves.toBe(true);
      const secondDone = await finish(second.job);
      expect(secondDone.outcome).toMatchObject({ state: "completed", session_applied: true });
      expect(secondDone.choice?.record.displayHash).toBe(displayHash(before));
      expect(secondDone.history.map(({ record }) => record.display)).toEqual([before]);

      // 3. 空の申告: 項目を省き、書き手が有効でも旧い表示の digest と一致する。
      const empty = await connect("empty-claim", { name: "\u200E", url: "http://plain.example" });
      const plain: ApprovalDisplay = { appName: shortKey(empty.app), method: "connect" };
      expect(empty.mine).toMatchObject({ display: plain, digest: displayHash(plain) });
      expect(Object.hasOwn(empty.mine?.display ?? {}, "clientMetadata")).toBe(false);
      expect(empty.theirs?.digest).toBe(displayHash(plain));

      // 4. 決定を追記した後・応答の前に中断し、書き手の設定を切り替えて再開しても、履歴は承認した待ちの表示のまま
      //    （t291 の指摘 1）。両方向を確かめる。
      for (const [id, atWait] of [
        ["interrupted-claimed", true],
        ["interrupted-plain", false],
      ] as const) {
        useWriter(atWait);
        // oxlint-disable-next-line eslint/no-await-in-loop -- each round uses the head left by the previous one
        const waiting = await connect(id, { name: "Interrupted App", url: "https://int.example" });
        const shown: ApprovalDisplay = {
          appName: shortKey(waiting.app),
          method: "connect",
          ...(atWait ? { clientMetadata: { name: "Interrupted App", host: "int.example" } } : {}),
        };
        expect(waiting.mine).toMatchObject({ display: shown, digest: displayHash(shown) });
        if (waiting.mine === undefined) throw new Error("Missing projection");
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential rounds
        await expect(
          d1Box.submit(waiting.mine, { action: "once", template: "minimal" }, pageApi.now()),
        ).resolves.toBe(true);
        interruptAuthorize.add(waiting.job);
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential rounds
        await worker.resume(d1.account, waiting.job);
        expect(interruptAuthorize.has(waiting.job)).toBe(false);
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential rounds
        const stopped = await current(d1.log);
        expect(stopped.currentRequest(waiting.app, id)?.original).toMatchObject({
          jobId: waiting.job,
          approvalSource: { jobId: waiting.job },
        });
        expect(
          [...(stopped.shared?.historyCandidates.values() ?? [])].filter(
            ({ record }) => record.jobId === waiting.job,
          ),
        ).toEqual([]);
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential rounds
        expect(await jobs.outcome(waiting.job)).toMatchObject({ state: "awaiting_approval" });
        useWriter(!atWait);
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential rounds
        const resumed = await finish(waiting.job);
        expect(resumed.outcome).toMatchObject({ state: "completed", session_applied: true });
        expect(resumed.choice?.record.displayHash).toBe(displayHash(shown));
        expect(resumed.history.map(({ record }) => record.display)).toEqual([shown]);
      }

      expect(
        issues.filter(
          (error) =>
            !(error instanceof Error && ["conflict", "unavailable"].includes(error.message)),
        ),
      ).toEqual([]);
    } finally {
      gate.enabled = false;
      pool.destroy();
      await server.close();
      dispose(d1, local);
      setDefaultCACertificates(trusted);
    }
  },
  90_000,
);
