/* oxlint-disable import/max-dependencies, eslint/max-lines, eslint/max-lines-per-function -- exercises real devices, relay, WASM and push */
// oxlint-disable vitest/no-conditional-in-test, vitest/no-conditional-expect -- the session fixture opens conditionally like shared-worker-e2e
// t507: bunker URI でつながったアプリの申告（名前とサイト）を、既定の設定のまま、別の端末もログから読む。
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { setTimeout as delay } from "node:timers/promises";
import { expect, test } from "vite-plus/test";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { v2 as nip44 } from "nostr-tools/nip44";
import { SimplePool } from "nostr-tools/pool";
import { devices } from "../../../apps/web/src/lib/account/index.ts";
import { ApiClient } from "../../../apps/web/src/lib/api/index.ts";
import { isRecord } from "../../../apps/web/src/lib/api/error.ts";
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
import type { ApprovalDisplay } from "../../../apps/web/src/lib/sync/shared-types.ts";
import { openPermissionLog } from "../../../apps/web/src/lib/sync/index.ts";
import { wasmForSync } from "../../../apps/web/src/lib/sync/signed-record-support.ts";
import { shortKey } from "../../../apps/web/src/lib/ui/client-meta.ts";
import { SharedWorker } from "../../../apps/web/src/lib/worker/shared-worker.ts";
import { SharedLocks } from "../../../apps/web/src/lib/worker/handoff-e2e-locks.ts";
import { NotificationCleanup } from "../../../apps/web/src/lib/worker/notification-cleanup.ts";
import { parsePushMessage } from "../../../apps/web/src/lib/worker/payload.ts";
import { gatedFetch } from "../../../apps/web/src/lib/worker/transport.ts";
import { fenceJob, observeCurrentDevice } from "../../../apps/web/src/lib/storage/index.ts";
import { e2eEnabled, launchSignerFixture } from "./signer-fixture.ts";

const display = (app: string, name?: string, host?: string): ApprovalDisplay => ({
  appName: shortKey(app),
  method: "connect",
  ...(name === undefined ? {} : { clientMetadata: { name, host: host ?? null } }),
});

test.skipIf(!e2eEnabled)(
  "t507: another device reads the claimed name of an app that connected by bunker URI, also after an interruption",
  async () => {
    // 切替の確認（L50）は無い。
    expect(sharedClientMetadataWriter(2)).toBe(false);
    const fixture = await launchSignerFixture(true, "shared");
    const trusted = getCACertificates("default");
    setDefaultCACertificates([...trusted, fixture.ca]);
    const pool = new SimplePool({ enablePing: false });
    const { server } = fixture;
    const d1 = await owner(server, 0);
    await rotate(d1.log, await rotationVersion(d1.log, d1.key.publicKey));
    const local = await pair(server, d1.account, d1, (await current(d1.log)).anchor);
    const issues: unknown[] = [];
    // The next authorize step fails after the decision was appended (finding 1 of t291).
    let interruptAuthorize = false;
    const transport: typeof fetch = (input, init) => {
      const body: unknown =
        init?.body instanceof Uint8Array
          ? JSON.parse(new TextDecoder().decode(init.body))
          : undefined;
      if (interruptAuthorize && isRecord(body) && body["step"] === "authorize") {
        interruptAuthorize = false;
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
      const pageApi = new ApiClient(server.publicOrigin, 2, d1.key, undefined, server.address);
      const jobs = new Jobs(pageApi);
      const arrivals = new Map<
        string,
        {
          push: Extract<NonNullable<ReturnType<typeof parsePushMessage>>, { type: "job" }>;
          operation: Promise<void>;
        }
      >();
      await fixture.push.subscribe(server.signed(d1.key), (value) => {
        const push = parsePushMessage(value);
        if (push?.type !== "job" || arrivals.has(push.job_id)) return Promise.resolve();
        const operation = worker.push(push);
        arrivals.set(push.job_id, { push, operation });
        return operation;
      });
      await delay(1100);

      const invitation = await fixture.invitation(server.signed(d1.key));
      const connect = async (id: string, metadata: Record<string, string>, wrong?: string) => {
        const issued = await d1.log.issueBunkerSecret(await current(d1.log), {
          signKinds: [],
          crypto: [],
        });
        if (issued.result !== "appended") throw new Error("Missing bunker secret");
        const sender = generateSecretKey();
        const params = [signerKey, wrong ?? issued.secret, "", JSON.stringify(metadata)];
        const seen = new Set(arrivals.keys());
        const content = nip44.encrypt(
          JSON.stringify({ id, method: "connect", params }),
          nip44.utils.getConversationKey(sender, signerKey),
        );
        await Promise.any(
          pool.publish(
            [invitation],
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
        const push = arrivals.get(next() ?? "")?.push;
        if (push === undefined) throw new Error("No delivery");
        await arrivals.get(push.job_id)?.operation;
        return { push, app: getPublicKey(sender), secret: issued.secret };
      };
      /** What the other device reads from the verified log. */
      const seenElsewhere = async (secret: string) =>
        (await current(local.log)).pairing?.({ secret });

      // 1. 申告は無害化して、つながった後に、別の端末もログから同じ名前を読む（利用者は URI を使ったアプリを後から知る）。
      const claimed = await connect("claimed", {
        name: " Example\u202E   Notes ",
        url: "https://Notes.Example:443/app?x=1",
        image: "https://notes.example/icon.png",
      });
      expect(await seenElsewhere(claimed.secret)).toMatchObject({
        client: claimed.app,
        state: "connected",
        display: display(claimed.app, "Example Notes", "notes.example"),
      });

      // 2. 空の申告は項目を省く。
      const empty = await connect("empty-claim", { name: "\u200E", url: "http://plain.example" });
      expect((await seenElsewhere(empty.secret))?.display).toEqual(display(empty.app));

      // 3. 決定を追記した後・応答の前に中断し、届け直しで再開しても、同じ申告を残す（t291 の指摘 1）。
      interruptAuthorize = true;
      const stopped = await connect("interrupted", {
        name: "Interrupted App",
        url: "https://int.example",
      });
      expect(interruptAuthorize).toBe(false);
      expect(await jobs.outcome(stopped.push.job_id)).toMatchObject({ state: "open" });
      expect((await seenElsewhere(stopped.secret))?.state).toBe("pending");
      await worker.push(stopped.push);
      expect(await seenElsewhere(stopped.secret)).toMatchObject({
        state: "connected",
        display: display(stopped.app, "Interrupted App", "int.example"),
      });

      // 4. 有効な secret を持たない相手の申告は、断った記録に残さない。
      const stranger = await connect("stranger", { name: "Stranger" }, "5e".repeat(32));
      const refused = [...((await current(local.log)).shared?.historyCandidates.values() ?? [])]
        .map(({ record }) => record)
        .filter(({ client }) => client === stranger.app);
      expect(refused).toMatchObject([{ result: "denied" }]);
      expect(refused[0]?.display).toEqual(display(stranger.app));

      expect(
        issues.filter(
          (error) =>
            !(error instanceof Error && ["conflict", "unavailable"].includes(error.message)),
        ),
      ).toEqual([]);
    } finally {
      pool.destroy();
      await server.close();
      dispose(d1, local);
      setDefaultCACertificates(trusted);
    }
  },
  90_000,
);
