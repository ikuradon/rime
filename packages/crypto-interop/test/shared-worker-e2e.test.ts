/* oxlint-disable import/max-dependencies, eslint/max-lines, eslint/max-lines-per-function -- exercises real devices, relay, WASM and push */
// oxlint-disable vitest/expect-expect, vitest/no-conditional-in-test -- parse observed HTTP and Web Push when counting fixture calls
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { setTimeout as delay } from "node:timers/promises";
import { expect, test } from "vite-plus/test";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { v2 as nip44 } from "nostr-tools/nip44";
import { SimplePool } from "nostr-tools/pool";
import { requestUrl } from "../../../apps/web/src/lib/account/integration-support.ts";
import { devices } from "../../../apps/web/src/lib/account/index.ts";
import { ApiClient } from "../../../apps/web/src/lib/api/index.ts";
import { isRecord } from "../../../apps/web/src/lib/api/error.ts";
import { Signer } from "../../../apps/web/src/lib/signer/index.ts";
import { Jobs } from "../../../apps/web/src/lib/signer/jobs.ts";
import {
  owner,
  pair,
  current,
  dispose,
  rotate,
  rotationVersion,
} from "../../../apps/web/src/lib/sync/integration-support.ts";
import { SharedWorker } from "../../../apps/web/src/lib/worker/shared-worker.ts";
import { SharedMailbox } from "../../../apps/web/src/lib/worker/shared-mailbox.ts";
import { SharedLocks } from "../../../apps/web/src/lib/worker/handoff-e2e-locks.ts";
import type { NotificationCleanup } from "../../../apps/web/src/lib/worker/notification-cleanup.ts";
import { parsePushMessage } from "../../../apps/web/src/lib/worker/payload.ts";
import { openPermissionLog } from "../../../apps/web/src/lib/sync/index.ts";
import { wasmForSync } from "../../../apps/web/src/lib/sync/signed-record-support.ts";
import { gatedFetch } from "../../../apps/web/src/lib/worker/transport.ts";
import { e2eEnabled, launchSignerFixture } from "./signer-fixture.ts";

async function sharedFlow(verifyReplayHistory: boolean): Promise<void> {
  const fixture = await launchSignerFixture(true, "shared");
  const trusted = getCACertificates("default");
  setDefaultCACertificates([...trusted, fixture.ca]);
  const pool = new SimplePool({ enablePing: false });
  const { server } = fixture;
  const d1 = await owner(server, 0);
  await rotate(d1.log, await rotationVersion(d1.log, d1.key.publicKey));
  const local = await pair(server, d1.account, d1, (await current(d1.log)).anchor);
  const observed: { target: string; method: string; body: unknown }[] = [];
  const issues: unknown[] = [];
  const replayReplies = new Map<string, unknown>();
  let dropResumeClaim = false;
  let lostDeferReplies = 0;
  let interruptOrdinary: "stop" | "release" | undefined;

  try {
    await rotate(d1.log, await rotationVersion(d1.log, d1.key.publicKey));
    const { signer_key: signerKey, user_key: userKey } = await devices(server.signed(d1.key));
    const wasm = await wasmForSync();
    const primaryLocks = new SharedLocks();
    const makeWorker = (device: typeof local) =>
      new SharedWorker({
        db: device.db,
        locks: device === d1 ? primaryLocks : new SharedLocks(),
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- notification-only fixture
        notifier: {
          current: () => Promise.resolve([]),
          show: () => Promise.resolve(),
          close: () => Promise.resolve(),
          closeCurrent: () => Promise.resolve(),
        } as unknown as NotificationCleanup,
        syncClock: () => Promise.resolve(true),
        changed: () => Promise.resolve(),
        report: (_where, error) => {
          issues.push(error);
        },
        open: (signal, releaseSignal, release) => {
          // oxlint-disable-next-line unicorn/consistent-function-scoping -- fresh transport belongs to each gated session
          const transport: typeof fetch = (input, init) => {
            const target = new URL(requestUrl(input)).pathname;
            const body: unknown =
              init?.body instanceof Uint8Array
                ? JSON.parse(new TextDecoder().decode(init.body))
                : undefined;
            observed.push({ target, method: init?.method ?? "GET", body });
            if (interruptOrdinary !== undefined && target.endsWith("/complete")) {
              // A signature share was produced locally, but the response was never sent.
              return Promise.resolve(
                Response.json({ error: { code: "lease_lost" } }, { status: 409 }),
              );
            }
            if (interruptOrdinary === "stop" && target.endsWith("/release"))
              return Promise.reject(new Error("worker stopped before release"));
            const response = fetch(input, init);
            if (
              lostDeferReplies > 0 &&
              body !== null &&
              typeof body === "object" &&
              "step" in body &&
              body.step === "defer"
            ) {
              lostDeferReplies -= 1;
              return response.then(() => {
                throw new Error("defer response lost");
              });
            }
            if (
              dropResumeClaim &&
              target.endsWith("/claim") &&
              body !== null &&
              typeof body === "object" &&
              "approval_fence" in body
            ) {
              dropResumeClaim = false;
              return response.then((reply) => {
                if (reply.ok) throw new Error("resumed claim response lost");
                return reply;
              });
            }
            if (
              body !== null &&
              typeof body === "object" &&
              "step" in body &&
              body.step === "republish"
            ) {
              return response.then(async (reply) => {
                if (reply.ok) replayReplies.set(target, await reply.clone().json());
                return reply;
              });
            }
            return response;
          };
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
          });
          const signer = new Signer({
            api,
            accountId: d1.account,
            userKey,
            signerKey,
            db: device.db,
            wasm: fixture.wasm,
            log,
          });
          return Promise.resolve({
            account: d1.account,
            device: device.key.publicKey,
            jobs: new Jobs(api),
            log,
            run: (outcome) => signer.handleShared(outcome),
            close() {},
          });
        },
      });
    let worker = makeWorker(d1);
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
    const secret = generateSecretKey();
    const who = getPublicKey(secret);
    const inbound = async (id: string, method: string, params: string[], sender = secret) => {
      const seen = new Set(arrivals.keys());
      const content = nip44.encrypt(
        JSON.stringify({ id, method, params }),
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
      await arrivals.get(job)?.operation;
      return job;
    };
    const job = await inbound("shared-connect", "connect", [signerKey]);
    const pageApi = new ApiClient(server.publicOrigin, d1.key, undefined, server.address, 2);
    const jobs = new Jobs(pageApi);
    const pending = await jobs.outcome(job);
    expect(pending).toMatchObject({
      state: "awaiting_approval",
    });
    expect(pending.lease_expires_at).toBeUndefined();
    const d1Box = new SharedMailbox(d1.db);
    const d2Box = new SharedMailbox(local.db);
    worker = makeWorker(d1);
    const backup = makeWorker(local);
    await backup.tick(d1.account);
    const [mine] = await d1Box.list(d1.account, d1.key.publicKey);
    const [theirs] = await d2Box.list(d1.account, local.key.publicKey);
    if (mine === undefined || theirs === undefined) throw new Error("Missing projection");
    expect(mine).toMatchObject({
      job,
      client: who,
      display: { method: "connect" },
      phase: "ready",
    });
    expect(theirs.fence).toBe(mine.fence);
    expect(Object.keys(mine).toSorted()).toEqual([
      "account",
      "approvalNotified",
      "client",
      "deadline",
      "device",
      "digest",
      "display",
      "expiresAt",
      "fence",
      "job",
      "phase",
    ]);
    const beforeChoice = observed.length;
    await expect(
      d1Box.submit(mine, { action: "once", template: "minimal" }, pageApi.now()),
    ).resolves.toBe(true);
    await expect(
      d2Box.submit(theirs, { action: "once", template: "minimal" }, pageApi.now()),
    ).resolves.toBe(true);
    await expect(d1Box.submit(mine, { action: "deny" }, pageApi.now())).resolves.toBe(false);
    expect(observed).toHaveLength(beforeChoice);
    await Promise.all([worker.resume(d1.account, job), backup.resume(d1.account, job)]);
    await backup.tick(d1.account);
    expect(await jobs.outcome(job)).toMatchObject({ state: "completed", session_applied: true });
    const snapshot = await current(d1.log);
    expect([...(snapshot.shared?.choices.values() ?? [])].map(({ record }) => record)).toEqual([
      expect.objectContaining({
        jobId: job,
        approvalFence: mine.fence,
        action: "once",
        template: "minimal",
      }),
    ]);
    expect(snapshot.currentRequest(who, "shared-connect")?.original).toMatchObject({
      jobId: job,
      effect: { kind: "connect", permissionsV2: { signKinds: [], crypto: [] } },
    });
    expect(observed.filter(({ target }) => target.endsWith("/complete"))).toHaveLength(1);
    expect(
      observed.filter(
        ({ body }) =>
          body !== null && typeof body === "object" && "step" in body && body.step === "defer",
      ),
    ).toHaveLength(1);
    expect(
      issues.filter(
        (error) => !(error instanceof Error && ["conflict", "unavailable"].includes(error.message)),
      ),
    ).toEqual([]);
    await expect(d2Box.list(d1.account, local.key.publicKey)).resolves.toEqual([]);
    const ping = await inbound("ping", "ping", []);
    expect((await jobs.outcome(ping)).state).toBe("completed");
    const unsupported = await inbound("unknown", "future_method", []);
    expect((await jobs.outcome(unsupported)).state).toBe("completed");
    // oxlint-disable eslint/no-await-in-loop -- each real-server round is isolated before switching the transport fault
    for (const mode of ["stop", "release"] as const) {
      interruptOrdinary = mode;
      const ordinary = await inbound(`ordinary-${mode}`, "ping", []);
      interruptOrdinary = undefined;
      const arrival = arrivals.get(ordinary);
      if (arrival === undefined) throw new Error("Missing ordinary delivery");
      const ids = { account: d1.account, device: d1.key.publicKey, job: ordinary };
      const open = await jobs.outcome(ordinary);
      expect(open.state).toBe("open");
      expect(open.lease_expires_at !== undefined).toBe(mode === "stop");
      expect(open.approval).toBeUndefined();
      expect(primaryLocks.free).toBe(true);
      await expect(d1Box.read(ids)).resolves.toBeUndefined();
      worker = makeWorker(d1);
      await worker.push(arrival.push);
      expect(await jobs.outcome(ordinary)).toMatchObject({ state: "completed", response_fence: 2 });
      const attempts = observed.filter(({ target }) => target === `/v1/jobs/${ordinary}/complete`);
      expect(attempts).toHaveLength(2);
      const first = attempts[0]?.body;
      const second = attempts[1]?.body;
      if (!isRecord(first) || !isRecord(second)) throw new Error("Missing response commitments");
      expect(first).toMatchObject({ lease: { fence: 1 } });
      expect(second).toMatchObject({ lease: { fence: 2 } });
      expect(typeof first["device_commitment"]).toBe("string");
      expect(typeof second["device_commitment"]).toBe("string");
      expect(first["device_commitment"]).not.toBe(second["device_commitment"]);
      expect(first["signature_share"]).not.toBe(second["signature_share"]);
      expect(
        observed.filter(
          ({ target, body }) =>
            target === `/v1/jobs/${ordinary}/claim` && isRecord(body) && "restart" in body,
        ),
      ).toHaveLength(mode === "stop" ? 1 : 0);
      await expect(d1Box.read(ids)).resolves.toBeUndefined();
    }
    // oxlint-enable eslint/no-await-in-loop
    const replay = await inbound("shared-connect", "connect", [signerKey]);
    expect(replayReplies.get(`/v1/jobs/${replay}/steps`)).toMatchObject({
      step: "republished",
      event_id: (await jobs.outcome(job)).response_event_id,
    });
    if (verifyReplayHistory) {
      const third = await pair(server, d1.account, d1, (await current(d1.log)).anchor);
      try {
        worker = makeWorker(d1);
        await rotate(d1.log, await rotationVersion(d1.log, d1.key.publicKey));
        const history = (await current(third.log)).shared?.history.get(replay);
        // oxlint-disable-next-line vitest/no-conditional-expect -- the F2 test alone enables this assertion
        expect(history?.record).toMatchObject({ mode: "replay", jobId: replay });
      } finally {
        dispose(third);
      }
    }
    const mismatch = await inbound("shared-connect", "ping", []);
    expect(await jobs.outcome(mismatch)).toMatchObject({ state: "closed" });
    const retry = await inbound("new-connect-id", "connect", [signerKey]);
    const resumed = await jobs.outcome(retry);
    expect(resumed).toMatchObject({ state: "completed", session_applied: false });
    expect(resumed.response_event_id).not.toBe((await jobs.outcome(job)).response_event_id);
    expect(
      (await current(d1.log)).currentRequest(who, "new-connect-id")?.original.onceSource?.jobId,
    ).toBe(job);
    const retryDevice = generateSecretKey();
    lostDeferReplies = 2;
    const interrupted = await inbound("lost-claim", "connect", [signerKey], retryDevice);
    const defers = observed.filter(
      ({ target, body }) =>
        target === `/v1/jobs/${interrupted}/steps` &&
        body !== null &&
        typeof body === "object" &&
        "step" in body &&
        body.step === "defer",
    );
    expect(defers).toHaveLength(2);
    expect(JSON.stringify(defers[0]?.body) === JSON.stringify(defers[1]?.body)).toBe(true);
    expect((await jobs.outcome(interrupted)).state).toBe("awaiting_approval");
    const projected = await d1Box.read({
      account: d1.account,
      device: d1.key.publicKey,
      job: interrupted,
    });
    if (projected === undefined) throw new Error("Missing interrupted wait");
    await expect(
      d1Box.submit(projected, { action: "once", template: "minimal" }, pageApi.now()),
    ).resolves.toBe(true);
    dropResumeClaim = true;
    await worker.resume(d1.account, interrupted);
    expect(await jobs.outcome(interrupted)).toMatchObject({
      state: "open",
      approval: { fence: projected.fence },
    });
    worker = makeWorker(d1);
    const beforeRestart = observed.length;
    const previousIssues = issues.length;
    await worker.resume(d1.account, interrupted);
    expect(
      issues.slice(previousIssues).map((e) => (e instanceof Error ? e.message : "unknown")),
    ).toEqual([]);
    expect(
      observed.slice(beforeRestart).map(({ target, method, body }) => ({
        path: target.split("/").at(-1),
        method,
        step: body !== null && typeof body === "object" && "step" in body ? body.step : "",
      })),
    ).toContainEqual({ path: "complete", method: "POST", step: "" });
    expect(await jobs.outcome(interrupted)).toMatchObject({
      state: "completed",
      response_fence: projected.fence + 2,
    });
    expect(
      observed.filter(
        ({ target, body }) =>
          target === `/v1/jobs/${interrupted}/claim` &&
          body !== null &&
          typeof body === "object" &&
          "restart" in body,
      ),
    ).toHaveLength(1);
    expect(
      observed.filter(({ target }) => target === `/v1/jobs/${interrupted}/complete`),
    ).toHaveLength(1);
  } finally {
    pool.destroy();
    await server.close();
    dispose(d1, local);
    setDefaultCACertificates(trusted);
  }
}

test.skipIf(!e2eEnabled)(
  "U1 U2 U3 U4 U5 U6 U7 U9 U10 U11 U15 U17 U19 U20: shared connect survives worker recreation and two competing choices",
  () => sharedFlow(false),
  60_000,
);

// After F2 (PR #61) lands, replace skip with skipIf(!e2eEnabled). The follower
// outcome must be completed, with the leader's event ID, its own fence and session_applied=false.
// oxlint-disable-next-line vitest/no-disabled-tests -- F2 supplies the outcome evidence this assertion requires
test.skip(
  "F2 U18/U20: a stopped follower's replay history is confirmed from outcome across rotation",
  () => sharedFlow(true),
  90_000,
);
