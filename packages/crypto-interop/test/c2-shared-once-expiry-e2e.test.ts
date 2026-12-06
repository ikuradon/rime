// oxlint-disable import/max-dependencies, eslint/max-lines, eslint/max-lines-per-function -- one live shared server, its device and a real client walk through the 5-minute boundary
// oxlint-disable vitest/no-conditional-in-test -- the transport selects the stopped job and step
/*
 * I6 3a fix 1 (review t324, finding 3): docs/i6-shared-switch.md §6.1:222 and architecture.md 4.4.5.3.
 * A new request ID for the same operation is decided inside the 5-minute short permit (the decision
 * record carries `onceSource`), the device stops before the confirm point, the boundary passes, and the
 * SW takes the job again. The selected response must be `approval_expired`, and the earlier allow —
 * including an A signature already made — must not be published.
 *
 * The window is the protocol constant (shared-state.ts `onceSeconds`, checked by every reader) and
 * request times may differ from the server by at most 60 s (rime-api `MAX_SKEW_SECS`), so a device clock
 * cannot be moved past the boundary. The case uses explicit stop points and waits for the real
 * boundary; it runs in its own file so the other signer E2E files run in parallel.
 */
import { setTimeout as delay } from "node:timers/promises";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { expect, test, vi } from "vite-plus/test";
import { BunkerSigner, parseBunkerInput } from "nostr-tools/nip46";
import { SimplePool } from "nostr-tools/pool";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { v2 as nip44 } from "nostr-tools/nip44";

import type { JobOutcome } from "../../api-types/src/index.ts";
import { requestUrl } from "../../../apps/web/src/lib/account/integration-support.ts";
import { devices } from "../../../apps/web/src/lib/account/index.ts";
import { isRecord } from "../../../apps/web/src/lib/api/error.ts";
import { Signer } from "../../../apps/web/src/lib/signer/index.ts";
import { Jobs } from "../../../apps/web/src/lib/signer/jobs.ts";
import { fenceJob, observeCurrentDevice } from "../../../apps/web/src/lib/storage/index.ts";
import {
  current,
  dispose,
  owner,
  rotate,
  rotationVersion,
} from "../../../apps/web/src/lib/sync/integration-support.ts";
import { openPermissionLog } from "../../../apps/web/src/lib/sync/index.ts";
import { onceSeconds } from "../../../apps/web/src/lib/sync/shared-state.ts";
import { wasmForSync } from "../../../apps/web/src/lib/sync/signed-record-support.ts";
import { SharedLocks } from "../../../apps/web/src/lib/worker/handoff-e2e-locks.ts";
import { NotificationCleanup } from "../../../apps/web/src/lib/worker/notification-cleanup.ts";
import { parsePushMessage } from "../../../apps/web/src/lib/worker/payload.ts";
import { SharedMailbox } from "../../../apps/web/src/lib/worker/shared-mailbox.ts";
import { SharedWorker } from "../../../apps/web/src/lib/worker/shared-worker.ts";
import { gatedFetch } from "../../../apps/web/src/lib/worker/transport.ts";
import { e2eEnabled, launchSignerFixture } from "./signer-fixture.ts";

vi.hoisted(() => {
  vi.stubEnv("VITE_RIME_JOB_PROTOCOL", "2");
});

type JobPush = Extract<NonNullable<ReturnType<typeof parsePushMessage>>, { type: "job" }>;
type Stop = "sign_user_event" | "complete";

function required<T>(value: T | null | undefined, what: string): T {
  if (value === null || value === undefined) throw new Error(`Missing ${what}`);
  return value;
}

function stepOf(body: unknown): string | undefined {
  return isRecord(body) && typeof body["step"] === "string" ? body["step"] : undefined;
}

function notifier(origin: string) {
  const journal = new Map<string, Response>();
  return new NotificationCleanup(
    { getNotifications: () => Promise.resolve([]), showNotification: () => Promise.resolve() },
    {
      has: () => Promise.resolve(journal.size > 0),
      open: () =>
        Promise.resolve({
          keys: () => Promise.resolve([...journal.keys()].map((url) => new Request(url))),
          match: (url) => Promise.resolve(journal.get(url)?.clone()),
          put: (url, response) => {
            journal.set(url, response.clone());
            return Promise.resolve();
          },
          delete: (url) => Promise.resolve(journal.delete(url)),
        }),
    },
    origin,
  );
}

test.skipIf(!e2eEnabled)(
  "a short permit decided inside its 5 minutes but confirmed after them selects approval_expired and publishes no earlier allow",
  async () => {
    const fixture = await launchSignerFixture(true, "shared");
    const trusted = getCACertificates("default");
    setDefaultCACertificates([...trusted, fixture.ca]);
    const pool = new SimplePool({ enablePing: false });
    const { server } = fixture;
    const d1 = await owner(server, 0);
    const posts: { id: string; step: string; status?: number }[] = [];
    const arrivals = new Map<string, { push: JobPush; handled: Promise<void> }>();
    const replies: { id: unknown; event: string; result?: unknown; error?: unknown }[] = [];
    // Jobs to stop at a step (the first such post and every later post of that job fail).
    const stopAt = new Map<string, Stop>();
    const stopped = new Map<string, Stop>();
    let nextStop: Stop | undefined;
    const issues: string[] = [];
    const stages: string[] = [];
    try {
      expect(fixture.api).toBe(2);
      await rotate(d1.log, await rotationVersion(d1.log, d1.key.publicKey));
      const api = server.signed(d1.key);
      const { signer_key: signerKey, user_key: userKey } = await devices(api);
      const account = d1.account;
      const transport: typeof fetch = async (input, init) => {
        const match = /^\/v1\/jobs\/([0-9a-f]{64})\/(\w+)$/u.exec(
          new URL(requestUrl(input)).pathname,
        );
        if (
          match?.[1] === undefined ||
          match[2] === undefined ||
          !(init?.body instanceof Uint8Array)
        )
          return fetch(input, init);
        const id = match[1];
        const step = stepOf(JSON.parse(new TextDecoder().decode(init.body))) ?? match[2];
        const entry: (typeof posts)[number] = { id, step };
        posts.push(entry);
        if (nextStop !== undefined && step === "bind_request" && !stopAt.has(id)) {
          stopAt.set(id, nextStop);
          nextStop = undefined;
        }
        const mode = stopAt.get(id);
        if (stopped.has(id) || (mode !== undefined && step === mode)) {
          if (mode !== undefined) stopped.set(id, mode);
          throw new Error(`device stopped before ${step}`);
        }
        const reply = await fetch(input, init);
        entry.status = reply.status;
        return reply;
      };
      const worker = new SharedWorker({
        db: d1.db,
        origin: server.publicOrigin,
        locks: new SharedLocks(),
        notifier: notifier(server.publicOrigin),
        syncClock: () => Promise.resolve(true),
        changed: () => Promise.resolve(),
        report: (where, error) => {
          issues.push(`${where}: ${error instanceof Error ? error.message : String(error)}`);
        },
        stage: (stage, id) => {
          stages.push(`${id.slice(0, 8)} ${stage}`);
        },
        open: async (signal, releaseSignal, release, writer) => {
          const ref = await observeCurrentDevice(
            d1.db,
            server.publicOrigin,
            { key: d1.key.publicKey, account },
            signal,
          );
          if (
            ref === undefined ||
            (writer !== undefined && !(await fenceJob(d1.db, writer, ref, signal)))
          )
            return null;
          const deviceApi = server.signed(
            d1.key,
            gatedFetch(signal, releaseSignal, transport, release),
          );
          const log = openPermissionLog({
            wasm: await wasmForSync(),
            api: deviceApi,
            db: d1.db,
            accountId: account,
            signerKey,
            key: d1.key,
            anchor: d1.anchor,
            signal,
            current: ref,
            ...(writer === undefined ? {} : { jobWriter: writer }),
          });
          const signer = new Signer({
            api: deviceApi,
            accountId: account,
            userKey,
            signerKey,
            db: d1.db,
            wasm: fixture.wasm,
            log,
            ...(writer === undefined ? {} : { jobWriter: writer }),
          });
          return {
            account,
            device: d1.key.publicKey,
            jobs: new Jobs(deviceApi),
            log,
            current: ref,
            ...(writer === undefined ? {} : { writer }),
            run: (outcome) => signer.handleShared(outcome),
            close() {},
          };
        },
      });
      const mailbox = new SharedMailbox(d1.db);
      const ids = (job: string) => ({ account, device: d1.key.publicKey, job });
      await fixture.push.subscribe(api, async (value) => {
        const push = parsePushMessage(value);
        if (push?.type !== "job" || arrivals.has(push.job_id)) return;
        const handled = worker.push(push);
        arrivals.set(push.job_id, { push, handled });
        await handled;
        // Connect with the minimal template; every signature then waits for a decision.
        const row = await mailbox.read(ids(push.job_id));
        if (row?.display.method !== "connect") return;
        await mailbox.submit(row, { action: "once", template: "minimal" }, api.now());
        await worker.resume(account, push.job_id);
      });
      await delay(1100);

      const key = generateSecretKey();
      const client = getPublicKey(key);
      const conversation = nip44.utils.getConversationKey(key, signerKey);
      const listening = Promise.withResolvers<void>();
      const watch = pool.subscribeMany(
        [fixture.builtin],
        { kinds: [24133], authors: [signerKey], "#p": [client] },
        {
          oneose: () => {
            listening.resolve();
          },
          onevent(event) {
            const message: unknown = JSON.parse(nip44.decrypt(event.content, conversation));
            if (isRecord(message))
              replies.push({
                id: message["id"],
                event: event.id,
                ...(message["result"] === undefined ? {} : { result: message["result"] }),
                ...(message["error"] === undefined ? {} : { error: message["error"] }),
              });
          },
        },
      );
      await listening.promise;
      const pointer = required(
        await parseBunkerInput(
          await new Signer({
            api,
            accountId: account,
            userKey,
            signerKey,
            db: d1.db,
            wasm: fixture.wasm,
            log: d1.log,
          }).createBunkerUri(),
        ),
        "bunker pointer",
      );
      const bunker = BunkerSigner.fromBunker(key, pointer, { pool, timeout: 30_000 });
      await bunker.connect();
      await bunker.close();

      const params = [
        JSON.stringify({
          kind: 1,
          created_at: api.now(),
          content: "short permit boundary",
          tags: [],
        }),
      ];
      const send = async (id: string): Promise<string> => {
        const before = new Set(arrivals.keys());
        const content = nip44.encrypt(
          JSON.stringify({ id, method: "sign_event", params }),
          conversation,
        );
        await Promise.any(
          pool.publish(
            [fixture.builtin],
            finalizeEvent(
              { kind: 24133, tags: [["p", signerKey]], created_at: api.now(), content },
              key,
            ),
          ),
        );
        const next = () => [...arrivals.keys()].find((job) => !before.has(job));
        await expect.poll(next, { timeout: 10_000 }).toBeDefined();
        return required(next(), "job");
      };
      const outcome = (job: string) => api.request<JobOutcome>("GET", `/v1/jobs/${job}/outcome`);
      const answers = (id: string) => replies.filter((reply) => reply.id === id);
      const delivery = (job: string) => required(arrivals.get(job), "delivery");

      // The original request waits; the page chooses `once`, which starts the 5-minute permit.
      const original = await send("original");
      // The mailbox row can be visible while the initial push still owns the job writer.
      // Resume tries that lock only once, so wait for this push to finish before submitting.
      await delivery(original).handled;
      const form = required(await mailbox.read(ids(original)), "original approval");
      expect(await mailbox.submit(form, { action: "once" }, api.now())).toBe(true);
      await worker.resume(account, original);
      expect(await outcome(original)).toMatchObject({ state: "completed" });
      const choice = required(
        [...((await current(d1.log)).shared?.choices.values() ?? [])].find(
          ({ record }) => record.jobId === original,
        ),
        "original choice",
      );
      const validBefore = choice.createdAt + onceSeconds;

      // New IDs for the same operation, decided inside the window from the short permit, late enough
      // that each job's own deadline outlasts the boundary (otherwise the server closes the job with no
      // answer). One stops before A's signature, the other after A signed but before `complete`.
      await expect
        .poll(() => api.now(), { timeout: onceSeconds * 1000, interval: 1000 })
        .toBeGreaterThanOrEqual(validBefore - 25);
      const decided = async (id: string, stop: Stop) => {
        nextStop = stop;
        const job = await send(id);
        await expect.poll(() => stopped.get(job), { timeout: 15_000 }).toBe(stop);
        const record = (await current(d1.log)).currentRequest(client, id)?.original;
        expect(record).toMatchObject({
          jobId: job,
          decision: { kind: "allow" },
          onceSource: { jobId: original, expiresAt: validBefore },
        });
        expect(api.now()).toBeLessThan(validBefore);
        // The job outlives the window by more than the stopped lease (10 s).
        expect(delivery(job).push.deadline).toBeGreaterThan(validBefore + 15);
        return job;
      };
      const beforeSignature = await decided("retry-before-signature", "sign_user_event");
      const afterSignature = await decided("retry-after-signature", "complete");
      const signed = (job: string) =>
        posts.filter(
          ({ id, step, status }) => id === job && step === "sign_user_event" && status === 200,
        ).length;
      expect([signed(beforeSignature), signed(afterSignature)]).toEqual([0, 1]);
      expect((await outcome(afterSignature)).user_signature).toBeDefined();
      expect([...answers("retry-before-signature"), ...answers("retry-after-signature")]).toEqual(
        [],
      );

      // Cross the boundary on the server clock, then let the SW take both jobs again.
      await expect
        .poll(() => api.now(), { timeout: (onceSeconds + 60) * 1000, interval: 2000 })
        .toBeGreaterThan(validBefore);
      for (const job of [beforeSignature, afterSignature]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- each stopped lease ends before the retake
        await expect
          .poll(async () => (await outcome(job)).lease_expires_at, { timeout: 15_000 })
          .toBeUndefined();
      }
      stopped.clear();
      stopAt.clear();
      for (const job of [beforeSignature, afterSignature]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- the SW takes the jobs one by one
        await worker.push(delivery(job).push);
      }
      for (const [id, job] of [
        ["retry-before-signature", beforeSignature],
        ["retry-after-signature", afterSignature],
      ] as const) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one answer per request ID
        await expect.poll(() => answers(id).length, { timeout: 10_000 }).toBe(1);
        const [answer] = answers(id);
        expect(answer).toMatchObject({ error: "approval_expired" });
        expect(answer).not.toHaveProperty("result");
        // oxlint-disable-next-line eslint/no-await-in-loop -- read the selected response
        const result = await outcome(job);
        expect(result).toMatchObject({ state: "completed" });
        expect(result.response_event_id).toBe(answer?.event);
      }
      // The earlier allow made no new A signature in the retake.
      expect([signed(beforeSignature), signed(afterSignature)]).toEqual([0, 1]);

      // After the boundary, a new ID for the same operation is no longer covered by the permit.
      const late = await send("retry-after-the-window");
      await expect
        .poll(async () => (await outcome(late)).state, { timeout: 10_000 })
        .toBe("awaiting_approval");
      expect(answers("retry-after-the-window")).toEqual([]);
      process.stdout.write(
        `short permit boundary: ${JSON.stringify({ validBefore, replies: replies.map(({ id, error }) => [id, error ?? "result"]), stages: stages.filter((line) => !line.startsWith(original.slice(0, 8))), issues })}\n`,
      );
      watch.close();
    } finally {
      pool.destroy();
      dispose(d1);
      await server.close();
      setDefaultCACertificates(trusted);
    }
  },
  480_000,
);
