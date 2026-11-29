/* oxlint-disable import/max-dependencies, eslint/max-lines, eslint/max-lines-per-function -- exercises real devices, relay, WASM and push */
// oxlint-disable vitest/expect-expect, vitest/no-conditional-in-test -- parse observed HTTP and Web Push when counting fixture calls
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { setTimeout as delay } from "node:timers/promises";
import { expect, test, vi } from "vite-plus/test";
import { BunkerSigner, createNostrConnectURI } from "nostr-tools/nip46";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { v2 as nip44 } from "nostr-tools/nip44";
import { SimplePool, type SubscribeManyParams } from "nostr-tools/pool";
import { requestUrl } from "../../../apps/web/src/lib/account/integration-support.ts";
import { devices } from "../../../apps/web/src/lib/account/index.ts";
import { ApiClient, opId } from "../../../apps/web/src/lib/api/index.ts";
import type { ClientSessionList } from "../../api-types/src/index.ts";
import { isRecord } from "../../../apps/web/src/lib/api/error.ts";
import {
  burstWarning,
  sharedProposal,
  validSelection,
} from "../../../apps/web/src/lib/signer/shared-proposal.ts";
import { expandTemplate } from "../../../apps/web/src/lib/signer/templates.ts";
import { shortKey } from "../../../apps/web/src/lib/ui/client-meta.ts";
import { templateCards } from "../../../apps/web/src/lib/ui/confirm-view.ts";
import { Signer } from "../../../apps/web/src/lib/signer/index.ts";
import { Jobs } from "../../../apps/web/src/lib/signer/jobs.ts";
import { PushHandler } from "../../../apps/web/src/lib/worker/handler.ts";
import {
  owner,
  pair,
  current,
  dispose,
  rotate,
  rotationVersion,
} from "../../../apps/web/src/lib/sync/integration-support.ts";
import { SharedWorker } from "../../../apps/web/src/lib/worker/shared-worker.ts";
import { ServerClock } from "../../../apps/web/src/lib/worker/clock.ts";
import {
  runtime,
  syncClock,
  useWorkerConnection,
} from "../../../apps/web/src/lib/worker/session-runtime.ts";
import { openSharedSession } from "../../../apps/web/src/lib/worker/shared-session.ts";
import { SharedMailbox } from "../../../apps/web/src/lib/worker/shared-mailbox.ts";
import { SharedLocks } from "../../../apps/web/src/lib/worker/handoff-e2e-locks.ts";
import { NotificationCleanup } from "../../../apps/web/src/lib/worker/notification-cleanup.ts";
import { parsePushMessage } from "../../../apps/web/src/lib/worker/payload.ts";
import { openPermissionLog } from "../../../apps/web/src/lib/sync/index.ts";
import { historyFromOutcome } from "../../../apps/web/src/lib/sync/shared-state.ts";
import { wasmForSync } from "../../../apps/web/src/lib/sync/signed-record-support.ts";
import { gatedFetch } from "../../../apps/web/src/lib/worker/transport.ts";
import { STORES, fenceJob, observeCurrentDevice } from "../../../apps/web/src/lib/storage/index.ts";
import { hex, rawGet, rawPut } from "../../../apps/web/src/lib/storage/test-support.ts";
import { e2eEnabled, launchSignerFixture, rustClient } from "./signer-fixture.ts";

vi.hoisted(() => {
  vi.stubEnv("VITE_RIME_JOB_PROTOCOL", "2");
});

/** `seen` が `expected` を、この順序で（間に別の段階があってよい）含むか。 */
function inOrder(seen: string[], expected: string[]): boolean {
  let at = 0;
  for (const stage of seen) if (stage === expected[at]) at += 1;
  return at === expected.length;
}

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
  let interruptReplay = false;
  let stoppedReplay: string | undefined;
  let stallNotifications = false;
  let stopBeforeSignature = false;
  let serverTimeUnavailable = false;
  let beforeComplete: (() => Promise<void>) | undefined;
  let completeStatus: number | undefined;
  let approveConnects = false;
  // 署名器の段階の通知（観測用）。値を持たない段階名とジョブ ID だけ。
  const stages: [string, string][] = [];
  const stagesOf = (job: string) => stages.filter(([, id]) => id === job).map(([stage]) => stage);

  try {
    await rotate(d1.log, await rotationVersion(d1.log, d1.key.publicKey));
    const { signer_key: signerKey, user_key: userKey } = await devices(server.signed(d1.key));
    const wasm = await wasmForSync();
    const primaryLocks = new SharedLocks();
    const stalledLookup = Promise.withResolvers<[]>().promise;
    const journal = new Map<string, Response>();
    const notifier = new NotificationCleanup(
      {
        getNotifications: () => (stallNotifications ? stalledLookup : Promise.resolve([])),
        showNotification: () => Promise.resolve(),
      },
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
    const makeWorker = (device: typeof local) =>
      new SharedWorker({
        db: device.db,
        origin: server.publicOrigin,
        locks: device === d1 ? primaryLocks : new SharedLocks(),
        notifier,
        syncClock: () => Promise.resolve(true),
        changed: () => Promise.resolve(),
        report: (_where, error) => {
          issues.push(error);
        },
        stage: (stage, id) => {
          stages.push([stage, id]);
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
          // oxlint-disable-next-line unicorn/consistent-function-scoping -- fresh transport belongs to each gated session
          const transport: typeof fetch = (input, init) => {
            const target = new URL(requestUrl(input)).pathname;
            const body: unknown =
              init?.body instanceof Uint8Array
                ? JSON.parse(new TextDecoder().decode(init.body))
                : undefined;
            observed.push({ target, method: init?.method ?? "GET", body });
            if (serverTimeUnavailable && target === "/v1/server")
              return Promise.resolve(new Response(null, { status: 503 }));
            if (stopBeforeSignature && isRecord(body) && body["step"] === "sign_user_event") {
              stopBeforeSignature = false;
              return Promise.resolve(
                Response.json({ error: { code: "lease_lost" } }, { status: 409 }),
              );
            }
            if (stoppedReplay !== undefined && target.startsWith(stoppedReplay))
              return Promise.reject(new Error("worker stopped after republish"));
            if (interruptOrdinary !== undefined && target.endsWith("/complete")) {
              // A signature share was produced locally, but the response was never sent.
              return Promise.resolve(
                Response.json({ error: { code: "lease_lost" } }, { status: 409 }),
              );
            }
            if (interruptOrdinary === "stop" && target.endsWith("/release"))
              return Promise.reject(new Error("worker stopped before release"));
            if (beforeComplete !== undefined && target.endsWith("/complete")) {
              const interrupt = beforeComplete;
              beforeComplete = undefined;
              return interrupt().then(async () => {
                const reply = await fetch(input, init);
                completeStatus = reply.status;
                return reply;
              });
            }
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
                if (reply.ok) {
                  replayReplies.set(target, await reply.clone().json());
                  if (interruptReplay) {
                    stoppedReplay = target.slice(0, -"/steps".length);
                    throw new Error("worker stopped after republish");
                  }
                }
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
            stage: (stage, id) => {
              stages.push([stage, id]);
            },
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
    let worker = makeWorker(d1);
    const pageApi = new ApiClient(server.publicOrigin, d1.key, undefined, server.address, 2);
    const jobs = new Jobs(pageApi);
    const d1Box = new SharedMailbox(d1.db);
    const approvalIds = (job: string) => ({ account: d1.account, device: d1.key.publicKey, job });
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
      const operation = worker.push(push).then(async () => {
        if (!approveConnects) return;
        const row = await d1Box.read(approvalIds(push.job_id));
        if (row?.display.method !== "connect") return;
        if (!(await d1Box.submit(row, { action: "once", template: "minimal" }, pageApi.now())))
          throw new Error("Missing connection approval");
        return worker.resume(d1.account, push.job_id);
      });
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
    const issueSecret = async () => {
      const issued = await d1.log.issueBunkerSecret(await current(d1.log));
      if (issued.result !== "appended") throw new Error("Missing bunker secret");
      return issued.secret;
    };
    const initialSecret = await issueSecret();
    const job = await inbound("shared-connect", "connect", [signerKey, initialSecret]);
    const pending = await jobs.outcome(job);
    expect(pending).toMatchObject({
      state: "awaiting_approval",
    });
    expect(pending.lease_expires_at).toBeUndefined();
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
      "notificationInstance",
      "origin",
      "phase",
      "revision",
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
    // 観測の段階: 承認待ちに入り（deferred）、承認後に再開し、署名・complete まで進んだ。
    expect(
      inOrder(stagesOf(job), [
        "claimed",
        "deferred",
        "approval_requested",
        "resumed",
        "signing",
        "signed",
        "completed",
      ]),
    ).toBe(true);
    const snapshot = await current(d1.log);
    expect([...(snapshot.shared?.once.values() ?? [])]).toEqual([]);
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
    const deniedSecret = generateSecretKey();
    const denied = await inbound(
      "refuse",
      "connect",
      [signerKey, await issueSecret()],
      deniedSecret,
    );
    await backup.tick(d1.account);
    const deniedForm = await d1Box.read({
      account: d1.account,
      device: d1.key.publicKey,
      job: denied,
    });
    const staleForm = await d2Box.read({
      account: d1.account,
      device: local.key.publicKey,
      job: denied,
    });
    if (deniedForm === undefined || staleForm === undefined) throw new Error("Missing denial form");
    await expect(d1Box.submit(deniedForm, { action: "deny" }, pageApi.now())).resolves.toBe(true);
    await expect(
      d2Box.submit(staleForm, { action: "once", template: "minimal" }, pageApi.now()),
    ).resolves.toBe(true);
    const listening = Promise.withResolvers<void>();
    const received = Promise.withResolvers<NonNullable<Awaited<ReturnType<typeof pool.get>>>>();
    const subscription = pool.subscribeMany(
      [fixture.builtin],
      { kinds: [24133], authors: [signerKey], "#p": [getPublicKey(deniedSecret)] },
      {
        oneose: () => {
          listening.resolve();
        },
        onevent: received.resolve,
        maxWait: 5000,
      },
    );
    await listening.promise;
    await worker.resume(d1.account, denied);
    const denial = await jobs.outcome(denied);
    expect(denial).toMatchObject({ state: "completed", session_applied: false });
    expect(
      inOrder(stagesOf(denied), [
        "claimed",
        "deferred",
        "resumed",
        "signing",
        "signed",
        "completed",
      ]),
    ).toBe(true);
    if (denial.response_event_id === undefined) throw new Error("Missing denial response");
    const reply = await Promise.race([received.promise, delay(5000, null, { ref: false })]);
    subscription.close();
    if (reply === null) throw new Error("Missing denial on relay");
    expect(reply.id).toBe(denial.response_event_id);
    const answer: unknown = JSON.parse(
      nip44.decrypt(reply.content, nip44.utils.getConversationKey(deniedSecret, signerKey)),
    );
    expect(answer).toMatchObject({ id: "refuse", error: "approval_denied" });

    // U16: restart the backup with an older submitted form and no knowledge of the denial.
    const beforeRestore = observed.length;
    const restored = makeWorker(local);
    await restored.tick(d1.account);
    await restored.resume(d1.account, denied);
    await expect(d2Box.read(staleForm)).resolves.toBeUndefined();
    const restoredCalls = observed.slice(beforeRestore);
    expect(restoredCalls).toContainEqual({
      target: `/v1/jobs/${denied}/outcome`,
      method: "GET",
      body: undefined,
    });
    expect(restoredCalls.some(({ target }) => target.startsWith("/v1/sync/records/after/"))).toBe(
      true,
    );
    expect(restoredCalls.filter(({ method }) => method === "POST")).toEqual([]);
    expect(await jobs.outcome(denied)).toEqual(denial);
    expect(observed.filter(({ target }) => target === `/v1/jobs/${denied}/complete`)).toHaveLength(
      1,
    );
    expect(
      [...((await current(local.log)).shared?.choices.values() ?? [])]
        .filter(({ record }) => record.jobId === denied)
        .map(({ record }) => record),
    ).toEqual([expect.objectContaining({ action: "deny", approvalFence: deniedForm.fence })]);

    const deniedArrival = arrivals.get(denied);
    if (deniedArrival === undefined) throw new Error("Missing denied delivery");
    const legacyRequests: { target: string; status: number }[] = [];
    const legacyApi = new ApiClient(
      server.publicOrigin,
      local.key,
      async (input, init) => {
        const response = await fetch(input, init);
        legacyRequests.push({
          target: new URL(requestUrl(input)).pathname,
          status: response.status,
        });
        return response;
      },
      server.address,
      1,
    );
    const legacySigner = new Signer({
      api: legacyApi,
      accountId: d1.account,
      userKey,
      signerKey,
      db: local.db,
      wasm: fixture.wasm,
      log: local.log,
    });
    const legacyErrors: unknown[] = [];
    const legacy = new PushHandler({
      notifier,
      locks: new SharedLocks(),
      syncClock: () => Promise.resolve(true),
      now: () => legacyApi.now(),
      approvalChannel: { postMessage() {} },
      accountChannel: { postMessage() {} },
      report: (_where, error) => {
        legacyErrors.push(error);
      },
      open: () =>
        Promise.resolve({
          handlePush: (message) => legacySigner.handlePush(message),
          jobEnded: () => false,
          claimHeld: () => false,
          outcome: () => Promise.resolve("unknown"),
          applyRevoked: () => Promise.resolve("ignored"),
          refreshDevices: () => Promise.resolve(),
          close() {},
        }),
    });
    await legacy.handle(deniedArrival.push);
    expect(legacyRequests).toEqual([{ target: `/v1/jobs/${denied}/claim`, status: 503 }]);
    expect(legacyErrors).toEqual([expect.objectContaining({ code: "unavailable" })]);
    expect(await jobs.outcome(denied)).toEqual(denial);
    const ping = await inbound("ping", "ping", []);
    expect((await jobs.outcome(ping)).state).toBe("completed");
    const unsupported = await inbound("unknown", "future_method", []);
    expect((await jobs.outcome(unsupported)).state).toBe("completed");
    // oxlint-disable eslint/no-await-in-loop -- each real-server round is isolated before switching the transport fault
    for (const mode of ["stop", "release"] as const) {
      interruptOrdinary = mode;
      stallNotifications = true;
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
      stallNotifications = false;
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
    interruptReplay = verifyReplayHistory;
    const replay = await inbound("shared-connect", "connect", [signerKey, initialSecret]);
    interruptReplay = false;
    expect(replayReplies.get(`/v1/jobs/${replay}/steps`)).toMatchObject({
      step: "republished",
      event_id: (await jobs.outcome(job)).response_event_id,
    });
    if (verifyReplayHistory) {
      // oxlint-disable-next-line vitest/no-conditional-expect -- replay interruption is exercised by the F2 test
      expect(stoppedReplay).toBe(`/v1/jobs/${replay}`);
      stoppedReplay = undefined;
      worker = makeWorker(d1);
      await worker.resume(d1.account, replay);
      const follower = await jobs.outcome(replay);
      const restoredLog = await current(d1.log);
      const candidate = [...(restoredLog.shared?.historyCandidates.values() ?? [])].find(
        ({ record }) => record.jobId === replay,
      );
      if (candidate === undefined) throw new Error("Missing replay candidate");
      const evidence = {
        record: {
          mode: "replay",
          jobId: replay,
          executionFence: candidate.record.executionFence,
          responseEventId: (await jobs.outcome(job)).response_event_id,
        },
        sessionApplied: false,
      };
      // oxlint-disable vitest/no-conditional-expect -- replay history assertions are exercised by the F2 test
      expect(follower).toMatchObject({
        state: "completed",
        response_event_id: evidence.record.responseEventId,
        response_fence: candidate.record.executionFence,
        session_applied: false,
      });
      expect(historyFromOutcome(candidate, follower)).toMatchObject(evidence);
      const third = await pair(server, d1.account, d1, restoredLog.anchor);
      try {
        await rotate(d1.log, await rotationVersion(d1.log, d1.key.publicKey));
        const history = (await current(third.log)).shared?.history.get(replay);
        expect(history).toMatchObject(evidence);
      } finally {
        dispose(third);
      }
      // oxlint-enable vitest/no-conditional-expect
    }
    const mismatch = await inbound("shared-connect", "ping", []);
    expect(await jobs.outcome(mismatch)).toMatchObject({ state: "closed" });
    const retry = await inbound("new-connect-id", "connect", [signerKey]);
    const resumed = await jobs.outcome(retry);
    expect(resumed).toMatchObject({ state: "completed", session_applied: false });
    expect(resumed.response_event_id).not.toBe((await jobs.outcome(job)).response_event_id);
    const confirmation = (await current(d1.log)).currentRequest(who, "new-connect-id")?.original;
    expect(confirmation?.decision).toEqual({ kind: "allow" });
    expect(confirmation?.effect).toBeUndefined();
    expect(confirmation?.consumeSecret).toBeUndefined();
    expect(confirmation?.onceSource).toBeUndefined();
    await inbound("wrong-b", "connect", [userKey, initialSecret]);
    expect((await current(d1.log)).currentRequest(who, "wrong-b")?.original.decision).toEqual({
      kind: "deny",
      reason: "wrong_signer",
    });
    const retryDevice = generateSecretKey();
    lostDeferReplies = 2;
    const interrupted = await inbound(
      "lost-claim",
      "connect",
      [signerKey, await issueSecret(), "sign_event:1"],
      retryDevice,
    );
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
      d1Box.submit(projected, { action: "once", template: "broad" }, pageApi.now()),
    ).resolves.toBe(true);
    dropResumeClaim = true;
    stallNotifications = true;
    await worker.resume(d1.account, interrupted);
    expect(await jobs.outcome(interrupted)).toMatchObject({
      state: "open",
      approval: { fence: projected.fence },
    });
    worker = makeWorker(d1);
    const beforeRestart = observed.length;
    const previousIssues = issues.length;
    await worker.resume(d1.account, interrupted);
    stallNotifications = false;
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

    if (!verifyReplayHistory) {
      const client = getPublicKey(retryDevice);
      const send = (id: string, draft: string) => inbound(id, "sign_event", [draft], retryDevice);
      const deliver = async (receiver: SharedWorker, jobId: string) => {
        const seen = arrivals.get(jobId);
        if (seen === undefined) throw new Error("Missing delivery");
        await receiver.push(seen.push);
      };
      const authority = { send, jobs, log: d1.log, worker, deliver, client };
      await verifyTransientClock(authority, (unavailable) => {
        serverTimeUnavailable = unavailable;
      });
      await verifyUnsignedHandoff({
        ...authority,
        backup,
        primary: d1,
        secondary: local,
        origin: server.publicOrigin,
        signerKey,
        secret: retryDevice,
        observed,
        interrupt: () => {
          stopBeforeSignature = true;
        },
      });
      await verifyBurst({
        ...authority,
        jobs,
        account: d1.account,
        device: d1.key.publicKey,
        mailbox: d1Box,
      });

      /* oxlint-disable vitest/no-conditional-expect -- exercise real clients once across the two shared-flow variants */
      const sessions = () => pageApi.request<ClientSessionList>("GET", "/v1/sessions");
      const before = (await sessions()).sessions.find((row) => row.client_key === who);
      if (before === undefined) throw new Error("Missing active session");
      const grants = (await current(d1.log)).clients.get(who);
      const fresh = await issueSecret();
      const reload = async (pointerSecret: string | null) => {
        const reloaded = BunkerSigner.fromBunker(
          secret,
          { pubkey: signerKey, secret: pointerSecret, relays: [fixture.builtin] },
          { pool, timeout: 8000 },
        );
        try {
          await reloaded.connect();
          return await reloaded.getPublicKey();
        } finally {
          await reloaded.close();
        }
      };
      await expect(reload(initialSecret)).resolves.toBe(userKey);
      await expect(reload(null)).resolves.toBe(userKey);
      await expect(reload(fresh)).resolves.toBe(userKey);
      expect((await sessions()).sessions.find((row) => row.client_key === who)).toEqual(before);
      expect((await current(d1.log)).clients.get(who)).toEqual(grants);
      expect((await current(d1.log)).secrets.has(fresh)).toBe(true);

      const waitingClient = BunkerSigner.fromBunker(
        secret,
        { pubkey: signerKey, secret: null, relays: [fixture.builtin] },
        { pool, timeout: 60_000 },
      );
      const outgoing = vi.spyOn(pool, "publish");
      try {
        const rpc = (index: number) => {
          const event = outgoing.mock.calls[index]?.[1];
          if (event === undefined) throw new Error("Missing client RPC");
          const key = nip44.utils.getConversationKey(secret, signerKey);
          const request: unknown = JSON.parse(nip44.decrypt(event.content, key));
          if (!isRecord(request) || typeof request["id"] !== "string") {
            throw new Error("Missing client request ID");
          }
          return request["id"];
        };
        const draft = {
          kind: 1,
          created_at: pageApi.now(),
          content: "Approved after the client stopped waiting",
          tags: [],
        };
        const seen = new Set(arrivals.keys());
        const newJob = () => [...arrivals.keys()].find((id) => !seen.has(id));
        const timedOut = waitingClient.signEvent(draft).then(
          () => null,
          (error: unknown) => error,
        );
        await expect.poll(newJob, { timeout: 8_000 }).toBeDefined();
        const original = newJob();
        if (original === undefined) throw new Error("Missing signing job");
        await arrivals.get(original)?.operation;
        expect(await jobs.outcome(original)).toMatchObject({ state: "awaiting_approval" });
        expect(await timedOut).toMatchObject({
          message: 'nostr-tools/nip46: timeout after 60000ms waiting for "sign_event"',
        });
        expect(await jobs.outcome(original)).toMatchObject({ state: "awaiting_approval" });

        const form = await d1Box.read(approvalIds(original));
        if (form === undefined) throw new Error("Missing late approval form");
        const approvedAt = pageApi.now();
        expect(await d1Box.submit(form, { action: "once" }, approvedAt)).toBe(true);
        await worker.resume(d1.account, original);
        const outcome = await jobs.outcome(original);
        expect(outcome.state).toBe("completed");
        expect(outcome.response_event_id).toMatch(/^[a-f0-9]{64}$/u);

        const repeated = await inbound(rpc(0), "sign_event", [JSON.stringify(draft)]);
        expect(replayReplies.get(`/v1/jobs/${repeated}/steps`)).toMatchObject({
          step: "republished",
          event_id: outcome.response_event_id,
        });
        const result = await waitingClient.signEvent(draft);
        expect(result).toMatchObject({ ...draft, pubkey: userKey });
        // Original, same-ID replay, then the new client RPC.
        const retryId = rpc(2);
        expect(retryId).not.toBe(rpc(0));
        const settled = await current(d1.log);
        const choice = [...(settled.shared?.choices.values() ?? [])].find(
          ({ record }) => record.jobId === original,
        );
        if (choice === undefined) throw new Error("Missing choice for the original job");
        const retryDecision = settled.currentRequest(who, retryId)?.original;
        expect(retryDecision?.onceSource).toMatchObject({
          jobId: original,
          expiresAt: choice.createdAt + 300,
        });
      } finally {
        outgoing.mockRestore();
        await waitingClient.close();
      }

      const rustUri = new URL(`bunker://${signerKey}`);
      rustUri.searchParams.append("relay", fixture.builtin);
      rustUri.searchParams.set("secret", await issueSecret());
      approveConnects = true;
      const rust = rustClient("reconnect", rustUri.href, userKey, fixture.caFile);
      try {
        await expect(rust.done).resolves.toBe(true);
      } finally {
        rust.child.kill();
        approveConnects = false;
      }

      // Close only the server row after the worker's final session read. The
      // shared authorization head is unchanged, so the generation must fence complete.
      beforeComplete = async () => {
        await pageApi.request("POST", "/v1/sessions/end", {
          op_id: opId(),
          account_id: d1.account,
          client_key: who,
          end: "logout",
          expected_generation: before.generation,
        });
      };
      const racing = await inbound("logout-race", "connect", [signerKey], secret);
      expect(completeStatus).toBe(409);
      expect((await jobs.outcome(racing)).response_event_id).toBeUndefined();
      expect((await sessions()).sessions.find((row) => row.client_key === who)).toMatchObject({
        state: "logged_out",
        generation: before.generation + 1,
      });
      await expect(reload(initialSecret)).rejects.toThrow("secret_used");
      await expect(reload(null)).rejects.toThrow("secret_required");
      /* oxlint-enable vitest/no-conditional-expect */
    }
  } finally {
    pool.destroy();
    await server.close();
    dispose(d1, local);
    setDefaultCACertificates(trusted);
  }
}

interface SigningFixture {
  send: (id: string, draft: string) => Promise<string>;
  jobs: Jobs;
  log: Parameters<typeof current>[0];
  worker: SharedWorker;
  deliver: (receiver: SharedWorker, job: string) => Promise<void>;
  client: string;
}

async function verifyTransientClock(
  { send, jobs, log, worker, deliver, client }: SigningFixture,
  unavailable: (value: boolean) => void,
) {
  const now = jobs.api.now();
  const drafts = [
    {
      kind: 27235,
      created_at: now,
      content: "",
      tags: [
        ["u", "https://api.example/a"],
        ["method", "GET"],
      ],
    },
    {
      kind: 24242,
      created_at: now,
      content: "",
      tags: [
        ["t", "delete"],
        ["expiration", String(now + 120)],
      ],
    },
  ];
  /* oxlint-disable eslint/no-await-in-loop -- each clock failure precedes a retry of that logical request */
  for (const draft of drafts) {
    const id = `clock-${draft.kind}`;
    unavailable(true);
    const job = await send(id, JSON.stringify(draft));
    expect(await jobs.outcome(job)).toMatchObject({ state: "open" });
    expect((await current(log)).currentRequest(client, id)).toBeUndefined();
    unavailable(false);
    await deliver(worker, job);
    expect(await jobs.outcome(job)).toMatchObject({ state: "awaiting_approval" });
  }
  /* oxlint-enable eslint/no-await-in-loop */
}

async function verifyUnsignedHandoff({
  send,
  jobs,
  log,
  worker,
  deliver,
  client,
  backup,
  primary,
  secondary,
  origin,
  signerKey,
  secret,
  observed,
  interrupt,
}: SigningFixture & {
  backup: SharedWorker;
  primary: Awaited<ReturnType<typeof owner>>;
  secondary: Awaited<ReturnType<typeof pair>>;
  origin: string;
  signerKey: string;
  secret: Uint8Array;
  observed: { target: string; body: unknown }[];
  interrupt: () => void;
}) {
  const eventKind = 24242;
  const key = (device: string) => [origin, primary.account, device, "auto-sign"];
  const conversation = nip44.utils.getConversationKey(secret, signerKey);
  const now = jobs.api.now();
  async function openUnsigned(id: string) {
    interrupt();
    const draft = JSON.stringify({
      kind: eventKind,
      created_at: jobs.api.now(),
      content: id,
      tags: [
        ["t", "get"],
        ["expiration", String(jobs.api.now() + 200)],
      ],
    });
    const job = await send(id, draft);
    expect((await current(log)).currentRequest(client, id)?.original).toMatchObject({
      jobId: job,
      decision: { kind: "allow" },
    });
    expect(await jobs.outcome(job)).toMatchObject({ state: "open" });
    return job;
  }
  async function verifyRetry(receiver: SharedWorker, job: string) {
    const start = observed.length;
    await deliver(receiver, job);
    expect(await jobs.outcome(job)).toMatchObject({ state: "completed" });
    const resumed = observed
      .slice(start)
      .filter(({ target }) => target.startsWith(`/v1/jobs/${job}/`));
    expect(resumed.some(({ body }) => isRecord(body) && body["step"] === "sign_user_event")).toBe(
      false,
    );
    const response = resumed.find(({ target }) => target.endsWith("/complete"))?.body;
    if (
      !isRecord(response) ||
      !isRecord(response["response"]) ||
      typeof response["response"]["content"] !== "string"
    )
      throw new Error("Missing encrypted response");
    expect(JSON.parse(nip44.decrypt(response["response"]["content"], conversation))).toMatchObject({
      error: "signature_rate_limited_retry",
    });
  }

  await rawPut(secondary.db, STORES.permissionLog, key(secondary.key.publicKey), {
    lastSeen: now,
    entries: Array.from({ length: 10 }, (_, i) => ({
      client,
      eventKind,
      reservedAt: now,
      job: hex(i + 1),
    })),
  });
  const takeover = await openUnsigned("full-device-handoff");
  await verifyRetry(backup, takeover);

  const failedRead = await openUnsigned("failed-window-read");
  // oxlint-disable-next-line typescript/unbound-method -- the spy invokes this with its original receiver
  const get = IDBObjectStore.prototype.get;
  const abortRead = vi.spyOn(IDBObjectStore.prototype, "get").mockImplementation(function (
    this: IDBObjectStore,
    id,
  ) {
    const result: IDBRequest<unknown> = get.call(this, id);
    if (Array.isArray(id) && id.at(-1) === "auto-sign") this.transaction.abort();
    return result;
  });
  try {
    await verifyRetry(worker, failedRead);
  } finally {
    abortRead.mockRestore();
  }

  const rollback = await openUnsigned("rolled-back-window");
  const ahead = jobs.api.now() + 60;
  await rawPut(primary.db, STORES.permissionLog, key(primary.key.publicKey), {
    lastSeen: ahead,
    entries: [{ client, eventKind, reservedAt: ahead, job: rollback }],
  });
  await verifyRetry(worker, rollback);
  await rawPut(primary.db, STORES.permissionLog, key(primary.key.publicKey), {
    lastSeen: jobs.api.now(),
    entries: [],
  });
}

// oxlint-disable-next-line vitest/no-conditional-expect -- this shared-flow phase runs once
async function verifyBurst({
  send,
  jobs,
  account,
  device,
  worker,
  mailbox,
  log,
  client,
}: {
  send: (id: string, draft: string) => Promise<string>;
  jobs: Jobs;
  account: string;
  device: string;
  worker: SharedWorker;
  mailbox: SharedMailbox;
  log: Parameters<typeof current>[0];
  client: string;
}) {
  function draft(index: number, kind = 1) {
    return JSON.stringify({
      kind,
      created_at: jobs.api.now(),
      content: `request ${index}`,
      tags: [],
    });
  }
  expect((await current(log)).permissionsV2?.(client)?.signKinds).toEqual([1]);
  /* oxlint-disable eslint/no-await-in-loop -- the 11th request follows ten completed reservations */
  for (let index = 0; index < 10; index += 1) {
    const job = await send(`burst-${index}`, draft(index));
    expect(await jobs.outcome(job)).toMatchObject({ state: "completed" });
  }
  /* oxlint-enable eslint/no-await-in-loop */
  const exact = draft(10);
  const manual = await send("burst-manual", exact);
  const form = await mailbox.read({ account, device, job: manual });
  if (form === undefined) throw new Error("Missing burst approval");
  expect(form.display.summary).toContain(burstWarning);
  expect(validSelection(form.display, { action: "always" })).toBe(false);
  expect(await mailbox.submit(form, { action: "once" }, jobs.api.now())).toBe(true);
  await worker.resume(account, manual);
  expect(await jobs.outcome(manual)).toMatchObject({ state: "completed" });
  const retry = await send("burst-retry", exact);
  expect(await jobs.outcome(retry)).toMatchObject({ state: "completed" });
  expect(
    (await current(log)).currentRequest(client, "burst-retry")?.original.onceSource?.jobId,
  ).toBe(manual);
  const distinct = await send("burst-distinct", draft(11));
  expect(await jobs.outcome(distinct)).toMatchObject({ state: "awaiting_approval" });
  const outside = await send("outside-template", draft(1, 20));
  expect(await jobs.outcome(outside)).toMatchObject({ state: "awaiting_approval" });
}

test.skipIf(!e2eEnabled)(
  "production shared session completes an approval and automatically signs the next request",
  async () => {
    const fixture = await launchSignerFixture(true, "shared");
    const trusted = getCACertificates("default");
    setDefaultCACertificates([...trusted, fixture.ca]);
    const pool = new SimplePool({ enablePing: false });
    const { server } = fixture;
    const device = await owner(server, 0);
    try {
      await rotate(device.log, await rotationVersion(device.log, device.key.publicKey));
      const api = server.signed(device.key);
      const { signer_key: signerKey } = await devices(api);
      const issued = await device.log.issueBunkerSecret(await current(device.log));
      if (issued.result !== "appended") throw new Error("Missing bunker secret");
      const clock = new ServerClock();
      useWorkerConnection(device.db);
      expect((await runtime(server.address)).protocol).toBe(2);
      const failures: unknown[] = [];
      const journal = new Map<string, Response>();
      const showNotification = vi.fn<
        (title: string, options?: NotificationOptions) => Promise<void>
      >(() => Promise.resolve());
      const worker = new SharedWorker({
        db: device.db,
        origin: server.publicOrigin,
        open: openSharedSession(server.address, clock),
        locks: new SharedLocks(),
        notifier: new NotificationCleanup(
          {
            getNotifications: () => Promise.resolve([]),
            showNotification,
          },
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
          server.publicOrigin,
        ),
        syncClock: syncClock(server.address, clock),
        changed: () => Promise.resolve(),
        report: (_where, error) => {
          failures.push(error);
        },
      });
      let delivered = Promise.withResolvers<string>();
      const seen = new Set<string>();
      await fixture.push.subscribe(api, async (value) => {
        const push = parsePushMessage(value);
        if (push?.type !== "job" || seen.has(push.job_id)) return;
        seen.add(push.job_id);
        const receipt = delivered;
        await worker.push(push);
        receipt.resolve(push.job_id);
      });
      await delay(1100);
      const client = generateSecretKey();
      const conversation = nip44.utils.getConversationKey(client, signerKey);
      const request = async (id: string, method: string, params: string[]): Promise<string> => {
        delivered = Promise.withResolvers<string>();
        const content = nip44.encrypt(JSON.stringify({ id, method, params }), conversation);
        await Promise.any(
          pool.publish(
            [fixture.builtin],
            finalizeEvent(
              { kind: 24133, tags: [["p", signerKey]], created_at: api.now(), content },
              client,
            ),
          ),
        );
        return delivered.promise;
      };
      const job = await request("production-connect", "connect", [
        signerKey,
        issued.secret,
        "sign_event:1",
      ]);
      expect(failures).toEqual([]);
      const jobs = new Jobs(api);
      expect(await jobs.outcome(job)).toMatchObject({ state: "awaiting_approval" });
      const mailbox = new SharedMailbox(device.db);
      const row = await mailbox.read({
        account: device.account,
        device: device.key.publicKey,
        job,
      });
      if (row === undefined) throw new Error("Missing projected approval");
      expect(
        showNotification.mock.calls.some(([, options]) => {
          const data: unknown = options?.data;
          return isRecord(data) && data["approvalFence"] === row.fence;
        }),
      ).toBe(true);
      await expect(
        mailbox.submit(row, { action: "once", template: "broad" }, api.now()),
      ).resolves.toBe(true);
      await worker.resume(device.account, job);
      expect(failures).toEqual([]);
      expect(await jobs.outcome(job)).toMatchObject({ state: "completed", session_applied: true });
      await expect(mailbox.read(row)).resolves.toBeUndefined();
      const sign = await request("production-sign", "sign_event", [
        JSON.stringify({
          kind: 1,
          content: "production runtime auto-sign",
          tags: [],
          created_at: api.now(),
        }),
      ]);
      expect(failures).toEqual([]);
      expect(await jobs.outcome(sign)).toMatchObject({ state: "completed" });
      await expect(mailbox.read({ ...row, job: sign })).resolves.toBeUndefined();
      expect(
        await rawGet(device.db, STORES.permissionLog, [
          server.publicOrigin,
          device.account,
          device.key.publicKey,
          "auto-sign",
        ]),
      ).toMatchObject({
        entries: [{ job: sign, eventKind: 1, client: getPublicKey(client) }],
      });
    } finally {
      pool.destroy();
      dispose(device);
      await server.close();
      setDefaultCACertificates(trusted);
    }
  },
  25_000,
);

test.skipIf(!e2eEnabled)(
  "G1 U1–U7 U9–U11 U15–U17 U19 U20: shared approval, template intersection and burst retries",
  () => sharedFlow(false),
  165_000,
);

test.skipIf(!e2eEnabled)(
  "F2 U18/U20: a stopped follower's replay history is confirmed from outcome across rotation",
  () => sharedFlow(true),
  90_000,
);

/** EOSE を受けたら、クライアントが待ち受けを始めたと分かる pool。 */
class ReadyPool extends SimplePool {
  ready = Promise.withResolvers<void>();

  override subscribe(...args: Parameters<SimplePool["subscribe"]>) {
    const [relays, filter, params] = args;
    const wrapped: SubscribeManyParams = {
      ...params,
      oneose: () => {
        params.oneose?.();
        this.ready.resolve();
      },
    };
    return super.subscribe(relays, filter, wrapped);
  }
}

test.skipIf(!e2eEnabled)(
  "I3b-2a L51: shared outbound grants the chosen card, records one history candidate and confirms the connection",
  async () => {
    const fixture = await launchSignerFixture(true, "shared");
    const trusted = getCACertificates("default");
    setDefaultCACertificates([...trusted, fixture.ca]);
    const { server } = fixture;
    const device = await owner(server, 0);
    const pools: SimplePool[] = [];
    try {
      await rotate(device.log, await rotationVersion(device.log, device.key.publicKey));
      const api = server.signed(device.key);
      expect(api.protocol).toBe(2);
      const { signer_key: signerKey, user_key: userKey } = await devices(api);
      const signerFor = (transport?: typeof fetch) =>
        new Signer({
          api: transport === undefined ? api : server.signed(device.key, transport),
          accountId: device.account,
          userKey,
          signerKey,
          db: device.db,
          wasm: fixture.wasm,
          log: device.log,
        });
      const jobs = new Jobs(api);
      const decisionFor = async (client: string, kind: number) =>
        sharedProposal(
          await current(device.log),
          client,
          signerKey,
          {
            id: `k${kind}`,
            method: "sign_event",
            event: { kind, created_at: api.now(), tags: [], content: "", pubkey: userKey },
          },
          { now: api.now(), userKey, relays: [] },
        ).kind;
      const nostrconnect = (perms: string[]) => {
        const secret = generateSecretKey();
        const uri = createNostrConnectURI({
          clientPubkey: getPublicKey(secret),
          relays: [fixture.outbound.url],
          secret: opId(),
          perms,
          name: "Example <b>Reader</b>",
        });
        return { secret, uri, client: getPublicKey(secret) };
      };
      const jobsOf = async (client: string) => {
        const snapshot = await current(device.log);
        const shared = snapshot.shared;
        return [
          ...(shared?.historyCandidates.values() ?? []),
          ...(shared?.history.values() ?? []),
        ].filter(({ record }) => record.kind === "job_history" && record.client === client);
      };

      // 1) 狭い申告 × 基本: 付与は、画面のカードと同じ expandTemplate の結果（kind 1・7）。
      const perms = ["sign_event:1", "sign_event:7", "nip44_decrypt"];
      const first = nostrconnect(perms);
      const shown = templateCards(perms.join(",")).find((card) => card.id === "basic");
      expect(shown?.kinds).toEqual([1, 7]);
      const readyPool = new ReadyPool({ enablePing: false });
      pools.push(readyPool);
      const waiting = BunkerSigner.fromURI(first.secret, first.uri, { pool: readyPool }, 15_000);
      void waiting.catch(() => {});
      await readyPool.ready.promise;
      const result = await signerFor().connectOutbound(first.uri, { template: "basic" });
      expect(result.kind).toBe("completed");
      const client = await waiting;
      try {
        expect(client.bp.pubkey).toBe(signerKey);
        const snapshot = await current(device.log);
        expect(snapshot.clients.get(first.client)).toMatchObject({ connected: true });
        expect(snapshot.permissionsV2?.(first.client)).toEqual({
          signKinds: shown?.kinds,
          crypto: [],
        });
        expect(snapshot.permissionsV2?.(first.client)).toEqual(
          expandTemplate("basic", perms.join(",")),
        );
        expect([...snapshot.pending.values()].map(({ record }) => record.kind)).not.toContain(
          "decision",
        );
        expect(await decisionFor(first.client, 1)).toBe("allow");
        expect(await decisionFor(first.client, 7)).toBe("allow");
        expect(await decisionFor(first.client, 6)).toBe("ask");
        // 履歴の候補は、この接続で一つだけ。名前は申告値ではなく C の短縮鍵、申告は正規形だけ。
        const histories = await jobsOf(first.client);
        expect(histories).toHaveLength(1);
        const [history] = histories;
        if (history?.record.kind !== "job_history") throw new Error("missing outbound history");
        expect(history.record).toMatchObject({
          mode: "manual",
          result: "ok",
          display: {
            appName: shortKey(first.client),
            method: "connect",
            requestedPermissions: "sign_event:1,sign_event:7,nip44_decrypt",
          },
        });
        expect(JSON.stringify(history.record)).not.toContain("Reader");
        // 同じ応答の候補は二度書けない（一回性。ジョブ・fence・応答 ID の一意タグ）。
        const again = await device.log.appendApproval?.(await current(device.log), history.record);
        expect(again?.result).toBe("tag_taken");
        expect(await jobsOf(first.client)).toHaveLength(1);
        // サーバの行も、この接続で known になっている（ジョブの完了で session_applied）。
        expect(await jobs.outcome(history.record.jobId)).toMatchObject({
          state: "completed",
          session_applied: true,
        });
        const { sessions } = await api.request<ClientSessionList>("GET", "/v1/sessions");
        expect(sessions.find((row) => row.client_key === first.client)?.state).toBe("known");
      } finally {
        await client.close();
      }

      // 2) 失敗: 完了の送信が届かない。接続は確定せず、確定した履歴も残らない。
      const failing = nostrconnect([]);
      const seenJobs: string[] = [];
      const transport: typeof fetch = (input, options) => {
        const path = new URL(requestUrl(input)).pathname;
        if (!path.endsWith("/complete")) return server.forward(input, options);
        seenJobs.push(path.split("/")[3] ?? "");
        return Promise.reject(new TypeError("connection lost before completion"));
      };
      expect(
        (await signerFor(transport).connectOutbound(failing.uri, { template: "broad" })).kind,
      ).toBe("released");
      const [failedJob] = seenJobs;
      if (failedJob === undefined) throw new Error("completion was never attempted");
      const after = await current(device.log);
      expect(after.clients.get(failing.client)?.connected ?? false).toBe(false);
      expect(after.permissionsV2?.(failing.client)?.signKinds ?? []).toEqual([]);
      expect(after.shared?.history.has(failedJob)).toBe(false);
      const outcome = await jobs.outcome(failedJob);
      expect(outcome.state).not.toBe("completed");
      // 書いた候補は、サーバの完了と照合できないので、履歴にも接続の確定にも使えない。
      const written = [...(after.shared?.historyCandidates.values() ?? [])].filter(
        (candidate) => candidate.record.jobId === failedJob,
      );
      expect(written.length).toBeLessThanOrEqual(1);
      expect(
        written.every((candidate) => historyFromOutcome(candidate, outcome) === undefined),
      ).toBe(true);
      expect(await decisionFor(failing.client, 1)).toBe("deny");
    } finally {
      for (const pool of pools) pool.destroy();
      dispose(device);
      await server.close();
      setDefaultCACertificates(trusted);
    }
  },
  45_000,
);
