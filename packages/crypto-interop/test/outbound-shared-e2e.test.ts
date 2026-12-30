// oxlint-disable import/max-dependencies, eslint/max-lines, eslint/max-lines-per-function, vitest/no-conditional-in-test, vitest/no-conditional-expect -- each case asserts its own fault boundary
import { createHash } from "node:crypto";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { setTimeout as delay } from "node:timers/promises";
import { v2 as nip44 } from "nostr-tools/nip44";
import type {
  AppendSyncReply,
  ClientSessionList,
  JobOutcome,
  OutboundJob,
} from "../../api-types/src/index.ts";
import { createNostrConnectURI } from "nostr-tools/nip46";
import { SimplePool } from "nostr-tools/pool";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { assert, expect, test, vi } from "vite-plus/test";
import { devices, revokeDevice } from "../../../apps/web/src/lib/account/index.ts";
import { requestUrl } from "../../../apps/web/src/lib/account/integration-support.ts";
import { opId } from "../../../apps/web/src/lib/api/index.ts";
import { isRecord, SyncRulesMismatch } from "../../../apps/web/src/lib/api/error.ts";
import { Signer } from "../../../apps/web/src/lib/signer/index.ts";
import { isApiError, Jobs } from "../../../apps/web/src/lib/signer/jobs.ts";
import {
  deleteSettledOutboundResults,
  LogStore,
  observeCurrentDevice,
  observeCurrentPairing,
  outboundResults,
  saveOutboundResult,
  WorkerDiagnostics,
} from "../../../apps/web/src/lib/storage/index.ts";
import {
  append,
  current,
  dispose,
  owner,
  pair,
  rotate,
  rotationVersion,
} from "../../../apps/web/src/lib/sync/integration-support.ts";
import type * as DecisionWire from "../../../apps/web/src/lib/sync/decision-wire.ts";
import type { LogDecision, PermissionLog } from "../../../apps/web/src/lib/sync/index.ts";
import { outcomeRetention } from "../../../apps/web/src/lib/sync/shared-state.ts";
import { wasmForSync } from "../../../apps/web/src/lib/sync/signed-record-support.ts";
import { syncMembership } from "../../../apps/web/src/lib/ui/membership.ts";
import { readNostrConnect } from "../../../apps/web/src/lib/ui/permissions.ts";
import { SharedLocks } from "../../../apps/web/src/lib/worker/handoff-e2e-locks.ts";
import { e2eEnabled, launchSignerFixture } from "./signer-fixture.ts";

const legacyReader = vi.hoisted(() => ({ enabled: false }));

vi.mock("../../../apps/web/src/lib/sync/decision-wire.ts", async (load) => {
  const wire = await load<typeof DecisionWire>();
  const isDecision: typeof wire.isDecision = (value, version): value is LogDecision =>
    // The predecessor's v2 decision allowlist was exhaustive and omitted outbound.
    !(
      legacyReader.enabled &&
      value !== null &&
      typeof value === "object" &&
      Object.hasOwn(value, "outbound")
    ) && wire.isDecision(value, version);
  return { ...wire, isDecision };
});

type Fixture = Awaited<ReturnType<typeof launchSignerFixture>>;
type Device = Awaited<ReturnType<typeof pair>>;
type Fault =
  | "success"
  | "no_reserve_reply"
  | "no_complete_reply"
  | "no_complete_send"
  | "no_log_reply"
  | "rules_mismatch"
  | "reconcile_rules_mismatch"
  | "sync_conflict"
  | "release_before"
  | "release_after"
  | "open_before"
  | "open_after";

async function foregroundSync(
  { server, wasm }: Fixture,
  device: Device,
  accountId: string,
  log: PermissionLog,
  transport?: typeof fetch,
) {
  const binding = await observeCurrentPairing(device.db, server.publicOrigin, {
    account: accountId,
    key: device.key.publicKey,
  });
  assert(binding?.identity !== undefined, "the foreground browser has its verified pairing");
  const api = server.signed(device.key, transport);
  return syncMembership(
    {
      accountId,
      api,
      key: device.key,
      log,
      identity: binding.identity,
      current: binding.current,
      rt: {
        wasm: { ...wasm, ...(await wasmForSync()) },
        db: device.db,
        origin: server.publicOrigin,
        requestOrigin: server.address,
        protocol: 2,
        ...(transport === undefined ? {} : { transport }),
      },
    },
    await devices(api),
  );
}

function jsonBody(init: RequestInit | undefined): Record<string, unknown> {
  if (!(init?.body instanceof Uint8Array)) return {};
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- observes API requests emitted by the fixture signer
  return JSON.parse(new TextDecoder().decode(init.body)) as Record<string, unknown>;
}

async function waitFor<T>(work: Promise<T>, stage: string): Promise<T> {
  const expired = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    expired.reject(new Error(`Fixture timed out waiting for ${stage}`));
  }, 12_000);
  try {
    return await Promise.race([work, expired.promise]);
  } finally {
    clearTimeout(timer);
  }
}

async function scenario(
  exercise: (fixture: Fixture, a: Device, b: Device, accountId: string) => Promise<void>,
): Promise<void> {
  const fixture = await launchSignerFixture(true, "shared");
  const trusted = getCACertificates("default");
  setDefaultCACertificates([...trusted, fixture.ca]);
  vi.stubGlobal("navigator", { locks: new SharedLocks() });
  vi.stubGlobal("RIME_NOTIFICATION_PROBE", false);
  const opened: Device[] = [];
  try {
    const b = await owner(fixture.server, 0);
    opened.push(b);
    await rotate(b.log, await rotationVersion(b.log, b.key.publicKey));
    const a = await pair(fixture.server, b.account, b, (await current(b.log)).anchor);
    opened.push(a);
    await rotate(b.log, await rotationVersion(b.log, b.key.publicKey));
    await exercise(fixture, a, b, b.account);
  } finally {
    dispose(...opened);
    await fixture.server.close();
    vi.unstubAllGlobals();
    setDefaultCACertificates(trusted);
  }
}

async function source(fixture: Fixture, a: Device, accountId: string, initialFault: Fault) {
  const { server } = fixture;
  const client = getPublicKey(generateSecretKey());
  const uri = createNostrConnectURI({
    clientPubkey: client,
    relays: [initialFault.endsWith("_before") ? "wss://127.0.0.1:1/relay" : fixture.outbound.url],
    secret: opId(),
    perms: ["sign_event:1"],
  });
  const trace: string[] = [];
  const reservations: string[] = [];
  const auth: ({ head: number; id: string } | undefined)[] = [];
  let lease: OutboundJob | undefined;
  let dropOutcome = false;
  let replaceOutcome: ((outcome: JobOutcome) => Response | undefined) | undefined;
  let fault = initialFault;
  let putComplete = 0;
  let authorizations = 0;
  let lostAppends = 0;
  let rulesLookups = 0;
  const enteredRelay = Promise.withResolvers<void>();
  const finishRelay = Promise.withResolvers<void>();
  let holdRelay = false;
  const outcomeTransport: typeof fetch = async (input, init) => {
    const reply = await fetch(input, init);
    if (replaceOutcome === undefined || !reply.ok || !requestUrl(input).endsWith("/outcome"))
      return reply;
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- real server outcome
    return replaceOutcome((await reply.clone().json()) as JobOutcome) ?? reply;
  };
  const fetcher: typeof fetch = async (input, init) => {
    const path = new URL(requestUrl(input)).pathname;
    const body = jsonBody(init);
    if (
      fault === "rules_mismatch" ||
      fault === "sync_conflict" ||
      (fault === "reconcile_rules_mismatch" && putComplete > 0)
    ) {
      if (path === "/v1/sync/records" && init?.method === "POST")
        return Response.json({ error: { code: "conflict" } }, { status: 409 });
      if (path === "/v1/server") {
        rulesLookups += 1;
        const reply = await fetch(input, init);
        if (fault === "sync_conflict") return reply;
        const info: unknown = await reply.json();
        assert(isRecord(info));
        const nextRules = "ab".repeat(32);
        assert(info["rules_id"] !== nextRules);
        return Response.json({ ...info, rules_id: nextRules });
      }
    }
    if (fault === "no_log_reply" && path === "/v1/sync/records" && init?.method === "POST") {
      const reply = await fetch(input, init);
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- real append response
      if (reply.ok && ((await reply.clone().json()) as AppendSyncReply).result === "appended") {
        lostAppends += 1;
        throw new TypeError("fixture lost the append reply");
      }
      return reply;
    }
    if (path === "/v1/outbound") {
      reservations.push(String(body["op_id"]));
      const reply = await fetch(input, init);
      if (reply.ok) {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- real server reply
        lease = (await reply.clone().json()) as OutboundJob;
      }
      if (fault === "no_reserve_reply") throw new TypeError("fixture lost reservation reply");
      return reply;
    }
    if (path.endsWith("/outcome") && dropOutcome) throw new TypeError("fixture offline");
    if (path.endsWith("/steps") && body["step"] === "authorize") {
      authorizations += 1;
      trace.push("authorize");
      if ((fault === "release_after" || fault === "open_after") && authorizations === 2)
        return Response.json({ error: { code: "conflict" } }, { status: 409 });
      const first = await fetch(input, init);
      if (first.ok && lease !== undefined) {
        auth.push(server.outboundAuthorization(lease.job_id));
        await server.signed(a.key).request("POST", path, body);
        auth.push(server.outboundAuthorization(lease.job_id));
      }
      return first;
    }
    if (body["step"] === "prepare_relays") {
      trace.push("prepare_relays");
      if (holdRelay) {
        enteredRelay.resolve();
        await finishRelay.promise;
      }
    }
    if (path.endsWith("/release") && (fault === "open_before" || fault === "open_after"))
      throw new TypeError("fixture stopped before release");
    if (path.endsWith("/complete")) {
      trace.push("complete");
      putComplete += 1;
      if (fault === "no_complete_send")
        throw new TypeError("fixture stopped before sending complete");
      const reply = await fetch(input, init);
      if (fault === "no_complete_reply") {
        assert(reply.ok, "complete or exact replay must succeed");
        throw new TypeError("fixture lost complete reply");
      }
      return reply;
    }
    return outcomeTransport(input, init);
  };
  const api = server.signed(a.key, fetcher);
  const ref = await observeCurrentDevice(a.db, api.origin, {
    account: accountId,
    key: a.key.publicKey,
  });
  assert(ref !== undefined, "paired browser has active storage identity");
  const { signer_key: signerKey, user_key: userKey } = await devices(api);
  const log = a.reopen(fetcher);
  // A stops after it learns the server result, before it can append confirm or cancel.
  if (initialFault !== "reconcile_rules_mismatch")
    vi.spyOn(log, "reconcileOutbound").mockResolvedValue();
  const signer = new Signer({
    api,
    accountId,
    userKey,
    signerKey,
    db: a.db,
    wasm: fixture.wasm,
    log,
    current: ref,
  });

  return {
    client,
    signerKey,
    signer,
    ref,
    api,
    log,
    trace,
    reservations,
    auth,
    uri,
    journal: signer.sharedOutbound,
    reopen: () =>
      new Signer({
        api,
        accountId,
        userKey,
        signerKey,
        db: a.db,
        wasm: fixture.wasm,
        log,
        current: ref,
      }).sharedOutbound,
    attempts: () => putComplete,
    lostAppends: () => lostAppends,
    rulesLookups: () => rulesLookups,
    job: () => {
      assert(lease !== undefined, "expected one server reservation");
      return lease;
    },
    fault: (value: Fault) => {
      fault = value;
    },
    muteOutcome: (value: boolean) => {
      dropOutcome = value;
    },
    replaceOutcome: (transform?: (outcome: JobOutcome) => Response | undefined) => {
      replaceOutcome = transform;
    },
    outcomeTransport,
    holdRelay: () => {
      holdRelay = true;
      return { ready: enteredRelay.promise, resume: finishRelay.resolve };
    },
  };
}

async function positions(b: Device, client: string, job: string, candidateCount: number) {
  const snapshot = await current(b.log);
  const pending = snapshot.pending.get(job);
  assert(pending, "expected the provisional decision before confirmation");
  const candidates = [...(snapshot.shared?.historyCandidates.values() ?? [])].filter(
    ({ record }) => record.jobId === job,
  );
  expect(candidates).toHaveLength(candidateCount);
  expect(snapshot.clients.get(client)?.connected).not.toBe(true);
  return pending.originSeq;
}

test.skipIf(!e2eEnabled).each(["active", "revoked", "journal", "network"] as const)(
  "B restores A's one outbound response and original grant after %s",
  (interruption) =>
    scenario(async (fixture, a, b, accountId) => {
      const { server } = fixture;
      const signer = await source(fixture, a, accountId, "success");
      const pool = new SimplePool({ enablePing: false });
      const ready = Promise.withResolvers<void>();
      const arrival = Promise.withResolvers<string>();
      const subscription = pool.subscribeMany(
        [fixture.outbound.url],
        { kinds: [24133], authors: [signer.signerKey], "#p": [signer.client] },
        {
          oneose: ready.resolve,
          onevent: ({ id }) => {
            arrival.resolve(id);
          },
          maxWait: 5000,
        },
      );
      let extra: Device | undefined;
      try {
        await waitFor(ready.promise, "external Relay subscription");
        const relay = signer.holdRelay();
        const connecting = signer.journal.connect(signer.uri, "minimal");
        try {
          const preparing = await waitFor(
            Promise.race([relay.ready.then(() => true), connecting.then(() => false)]),
            "the prepare_relays request",
          );
          assert(preparing, "the connection must reach Relay preparation");
          expect((await signer.reopen().connect(signer.uri, "minimal")).kind).toBe("busy");
        } finally {
          relay.resume();
        }
        expect((await connecting).kind).toBe("completed");
        const job = signer.job();
        const origin = await positions(b, signer.client, job.job_id, 1);
        expect(signer.reservations).toHaveLength(1);
        expect(signer.trace).toEqual(["authorize", "prepare_relays", "authorize", "complete"]);
        expect(signer.auth[0]).toEqual(signer.auth[1]);
        expect(signer.auth[2]).toEqual(signer.auth[3]);
        expect(signer.auth[2]?.head).toBeGreaterThan(signer.auth[0]?.head ?? 0);
        expect(signer.auth[2]?.id).not.toBe(signer.auth[0]?.id);
        const api = server.signed(b.key);
        const response = await new Jobs(api).outcome(job.job_id);
        assert(response.response_event_id !== undefined, "server selected the response");
        if (interruption === "active")
          extra = await pair(server, accountId, b, (await current(b.log)).anchor);
        else await revokeDevice(api, a.key.publicKey);
        if (interruption === "journal") server.divergeOutboundJournal(job.job_id, true);
        let offline = interruption === "network";
        let lookups = 0;
        const fetcher: typeof fetch = (input, init) => {
          if (new URL(requestUrl(input)).pathname.endsWith("/outcome")) {
            lookups += 1;
            if (offline) return Promise.reject(new TypeError("fixture offline"));
          }
          return fetch(input, init);
        };
        const log = b.reopen(fetcher);
        await rotate(log, await rotationVersion(log, b.key.publicKey));
        const rotated = await current(log);
        expect(lookups).toBe(1);
        if (interruption === "journal" || interruption === "network") {
          expect(rotated.pending.get(job.job_id)?.originSeq).toBe(origin);
          expect(rotated.shared?.historyCandidates.size).toBe(1);
          expect(rotated.shared?.unreconciled?.has(job.job_id)).toBe(true);
          expect(rotated.clients.get(signer.client)?.connected).not.toBe(true);
          if (interruption === "journal") server.divergeOutboundJournal(job.job_id, false);
          offline = false;
          await foregroundSync(fixture, b, accountId, log, fetcher);
          expect(lookups).toBe(2);
          expect((await current(log)).memberVersion).toBe(rotated.memberVersion);
        }
        const settled = await current(log);
        expect(settled.connectionSeq?.(signer.client)).toBe(origin);
        expect(settled.pending.has(job.job_id)).toBe(false);
        expect(settled.shared?.history.get(job.job_id)?.sessionApplied).toBe(true);
        expect(server.outboundResponseCount(job.job_id)).toBe(1);
        const { sessions } = await api.request<ClientSessionList>("GET", "/v1/sessions");
        expect(sessions.find(({ client_key }) => client_key === signer.client)?.generation).toBe(1);
        expect(
          (await waitFor(arrival.promise, "the Relay response")) === response.response_event_id,
        ).toBe(true);
      } finally {
        subscription.close();
        pool.destroy();
        if (extra !== undefined) dispose(extra);
      }
    }),
);

test.skipIf(!e2eEnabled).each(["rules_mismatch", "sync_conflict"] as const)(
  "shared outbound distinguishes %s while settling the reservation",
  (fault) =>
    scenario(async (fixture, a, b, accountId) => {
      const signer = await source(fixture, a, accountId, fault);
      const head = (await current(b.log)).head;
      const result = await signer.journal
        .connect(signer.uri, "minimal")
        .catch((cause: unknown) => cause);
      const job = signer.job();
      expect(signer.rulesLookups()).toBeGreaterThanOrEqual(1);
      expect(signer.trace).toEqual([]);
      expect((await current(b.log)).head).toEqual(head);
      expect((await signer.reopen().check(signer.client, true)).kind).toBe("released");
      expect(await outboundResults(a.db, signer.ref, signer.signerKey)).toMatchObject([
        { phase: "closed", jobId: job.job_id },
      ]);
      if (fault === "rules_mismatch") expect(result).toBeInstanceOf(SyncRulesMismatch);
      else expect(result).toEqual({ kind: "released" });
      const events = await new WorkerDiagnostics(a.db).read();
      expect(events.filter(({ event }) => event === "rules-mismatch")).toHaveLength(
        fault === "rules_mismatch" ? 1 : 0,
      );
    }),
);

test.skipIf(!e2eEnabled)(
  "shared outbound reports different rules during terminal reconciliation",
  () =>
    scenario(async (fixture, a, b, accountId) => {
      const signer = await source(fixture, a, accountId, "reconcile_rules_mismatch");
      const result = await signer.journal
        .connect(signer.uri, "minimal")
        .catch((cause: unknown) => cause);
      const job = signer.job();
      expect(signer.rulesLookups()).toBe(1);
      expect(signer.trace).toEqual(["authorize", "prepare_relays", "authorize", "complete"]);
      expect((await signer.reopen().check(signer.client, true)).kind).toBe("completed");
      expect((await current(b.log)).pending.has(job.job_id)).toBe(true);
      expect(result).toBeInstanceOf(SyncRulesMismatch);
      const events = await new WorkerDiagnostics(a.db).read();
      expect(events.filter(({ event }) => event === "rules-mismatch")).toHaveLength(1);
    }),
);

test
  .skipIf(!e2eEnabled)
  .each(["release_before", "release_after", "open_before", "open_after"] as const)(
  "%s preserves only the evidence the job can still settle",
  (fault) =>
    scenario(async (fixture, a, b, accountId) => {
      const signer = await source(fixture, a, accountId, fault);
      const open = fault.startsWith("open");
      expect((await signer.journal.connect(signer.uri, "minimal")).kind).toBe(
        open ? "checking" : "released",
      );
      const job = signer.job();
      const origin = await positions(b, signer.client, job.job_id, fault.endsWith("after") ? 1 : 0);
      const api = fixture.server.signed(b.key);
      await revokeDevice(api, a.key.publicKey);
      await rotate(b.log, await rotationVersion(b.log, b.key.publicKey));
      const rotated = await current(b.log);
      expect(rotated.pending.get(job.job_id)?.originSeq).toBe(open ? origin : undefined);
      if (open) {
        fixture.server.expireOutboundJob(job.job_id, api.now() - 1);
        await foregroundSync(fixture, b, accountId, b.log);
      }
      const closed = await current(b.log);
      expect(closed.clients.get(signer.client)?.connected).not.toBe(true);
      expect(closed.pending.has(job.job_id)).toBe(false);
      expect(closed.shared?.historyCandidates.size).toBe(0);
      expect(closed.memberVersion).toBe(rotated.memberVersion);
    }),
);

test.skipIf(!e2eEnabled)("a lost reservation reply reopens the same operation", () =>
  scenario(async (fixture, a, _b, accountId) => {
    const signer = await source(fixture, a, accountId, "no_reserve_reply");
    expect((await signer.journal.connect(signer.uri, "minimal")).kind).toBe("checking");
    const initial = signer.job().job_id;
    signer.fault("success");
    const newTab = signer.reopen();
    expect((await newTab.check(signer.client)).kind).toBe("needs_input");
    expect(signer.job().job_id === initial).toBe(true);
    expect((await newTab.connect(signer.uri, "minimal")).kind).toBe("completed");
    expect(new Set(signer.reservations).size).toBe(1);
    expect(signer.attempts()).toBe(1);
  }),
);

test.skipIf(!e2eEnabled)("lost append replies reuse the same decision and candidate", () =>
  scenario(async (fixture, a, b, accountId) => {
    const writer = await source(fixture, a, accountId, "no_log_reply");
    const base = (await current(b.log)).head.seq;
    expect((await writer.journal.connect(writer.uri, "minimal")).kind).toBe("completed");
    expect(writer.lostAppends()).toBe(2);
    expect(writer.reservations).toHaveLength(1);
    expect((await current(b.log)).head.seq).toBe(base + 2);
    await positions(b, writer.client, writer.job().job_id, 1);
    expect(writer.attempts()).toBe(1);
  }),
);

test.skipIf(!e2eEnabled)("QR and paste each make one reservation and write two records", () =>
  scenario(async (fixture, a, b, accountId) => {
    /* oxlint-disable eslint/no-await-in-loop -- both inputs use one server and Relay */
    for (const input of ["qr", "paste"]) {
      const writer = await source(fixture, a, accountId, "success");
      const uri = input === "qr" ? writer.uri : ` \n${writer.uri}\n `.trim();
      const info = readNostrConnect(uri);
      expect(info).toMatchObject({ client: writer.client, relays: [fixture.outbound.url] });
      assert(info !== null, "the connection card accepts the parsed input");
      const base = (await current(b.log)).head.seq;
      expect((await writer.journal.check(info.client)).kind).toBe("missing");
      expect(writer.reservations).toHaveLength(0);

      const relay = writer.holdRelay();
      const connecting = writer.journal.connect(uri, "minimal");
      try {
        await waitFor(relay.ready, "prepare_relays after approving the parsed input");
        expect((await writer.reopen().connect(uri, "minimal")).kind).toBe("busy");
      } finally {
        relay.resume();
      }
      expect((await connecting).kind).toBe("completed");
      const jobId = writer.job().job_id;
      const snapshot = await current(b.log);
      expect(snapshot.head.seq - base).toBe(2);
      expect(
        [...snapshot.pending.values()].filter(
          ({ record }) => record.kind === "decision" && record.client === info.client,
        ),
      ).toHaveLength(1);
      expect(await positions(b, info.client, jobId, 1)).toBe(base + 1);
      expect(writer.reservations).toHaveLength(1);
      expect(fixture.server.outboundResponseCount(jobId)).toBe(1);
    }
    /* oxlint-enable eslint/no-await-in-loop */
  }),
);

test
  .skipIf(!e2eEnabled)
  .each(["response_event_id", "response_fence", "session_applied", "404"] as const)(
  "an unknown complete remains provisional with outcome %s and recovers",
  (field) =>
    scenario(async (fixture, a, b, accountId) => {
      const writer = await source(fixture, a, accountId, "no_complete_reply");
      writer.replaceOutcome((outcome) => {
        assert(outcome.state === "completed", "the server actually completed the job");
        if (field === "404")
          return Response.json({ error: { code: "not_found" } }, { status: 404 });
        const wrong = {
          response_event_id: opId(),
          response_fence: (outcome.response_fence ?? 0) + 1,
          session_applied: false,
        };
        return Response.json({ ...outcome, [field]: wrong[field] });
      });
      expect((await writer.journal.connect(writer.uri, "minimal")).kind).toBe("checking");
      expect(writer.attempts()).toBe(2);
      const job = writer.job();
      expect(writer.api.now()).toBeLessThan(job.deadline);
      const read = () => outboundResults(a.db, writer.ref, writer.signerKey);
      const rows = await read();
      assert(rows?.length === 1 && rows[0]?.phase === "checking");
      const row = rows[0];
      expect(row.jobId).toBe(job.job_id);
      expect(row.fence).toBe(job.lease.fence);
      expect((await writer.reopen().check(writer.client, true)).kind).toBe("checking");
      expect(await read()).toEqual(rows);

      const origin = await positions(b, writer.client, job.job_id, 1);
      const proxy = b.reopen(writer.outcomeTransport);
      const before = await current(proxy);
      await foregroundSync(fixture, b, accountId, proxy, writer.outcomeTransport);
      const waiting = await current(proxy);
      expect(waiting.head).toEqual(before.head);
      expect(waiting.pending.has(job.job_id)).toBe(true);
      expect(waiting.shared?.history.has(job.job_id)).toBe(false);

      writer.replaceOutcome();
      expect(await writer.reopen().check(writer.client, true)).toMatchObject({
        kind: "completed",
        eventId: row.eventId,
      });
      expect(await read()).toEqual([{ ...row, phase: "completed" }]);
      await foregroundSync(fixture, b, accountId, proxy, writer.outcomeTransport);
      const restored = await current(proxy);
      expect(restored.memberVersion).toBe(before.memberVersion);
      expect(restored.connectionSeq?.(writer.client)).toBe(origin);
      expect(restored.pending.has(job.job_id)).toBe(false);
      expect(restored.shared?.history.get(job.job_id)?.sessionApplied).toBe(true);
      expect(fixture.server.outboundResponseCount(job.job_id)).toBe(1);
      expect(writer.reservations).toHaveLength(1);
    }),
);

test.skipIf(!e2eEnabled).each([true, false])(
  "complete retry with outcome interrupted=%s",
  (offline) =>
    scenario(async (fixture, a, b, accountId) => {
      const signer = await source(fixture, a, accountId, "no_complete_reply");
      signer.muteOutcome(offline);
      expect((await signer.journal.connect(signer.uri, "minimal")).kind).toBe(
        offline ? "checking" : "completed",
      );
      expect(signer.attempts()).toBe(2);
      const job = signer.job();
      await positions(b, signer.client, job.job_id, 1);
      if (offline) {
        const other = signer.reopen();
        expect((await other.connect(signer.uri, "minimal")).kind).toBe("checking");
        const clock = vi.spyOn(signer.api, "now").mockReturnValue(job.deadline + 1);
        try {
          expect((await other.check(signer.client)).kind).toBe("unknown");
          expect((await other.connect(signer.uri, "minimal")).kind).toBe("unknown");
          expect(signer.reservations).toHaveLength(1);
        } finally {
          clock.mockRestore();
        }
        signer.muteOutcome(false);
        expect((await other.check(signer.client, true)).kind).toBe("completed");
      }
      expect(fixture.server.outboundResponseCount(job.job_id)).toBe(1);
    }),
);

test.skipIf(!e2eEnabled).each(["logout", "block"] as const)(
  "late reconciliation preserves a subsequent %s",
  (kind) =>
    scenario(async (fixture, a, b, accountId) => {
      const signer = await source(fixture, a, accountId, "success");
      expect((await signer.journal.connect(signer.uri, "minimal")).kind).toBe("completed");
      await append(b.log, {
        kind: "restrict",
        client: signer.client,
        operationId: opId(),
        effect: { kind },
      });
      await b.log.reconcileOutbound?.();
      const snapshot = await current(b.log);
      expect(snapshot.clients.get(signer.client)?.connected).toBe(false);
      expect(snapshot.shared?.history.has(signer.job().job_id)).toBe(true);
    }),
);

test.skipIf(!e2eEnabled)(
  "an unresolved attempt cannot reserve again until an explicit review",
  () =>
    scenario(async (fixture, a, b, accountId) => {
      const signer = await source(fixture, a, accountId, "no_complete_send");
      signer.muteOutcome(true);
      expect((await signer.journal.connect(signer.uri, "minimal")).kind).toBe("checking");
      const original = signer.job();
      expect(signer.attempts()).toBe(2);
      expect(fixture.server.outboundResponseCount(original.job_id)).toBe(0);
      fixture.server.expireOutboundJob(original.job_id, signer.api.now() - 1);
      const old = (await outboundResults(a.db, signer.ref, signer.signerKey))?.[0];
      assert(old?.phase === "checking");
      const other = signer.reopen();
      const clock = vi.spyOn(signer.api, "now").mockReturnValue(original.deadline + 1);
      try {
        expect((await other.connect(signer.uri, "minimal")).kind).toBe("unknown");
        expect(signer.reservations).toHaveLength(1);
        const reviewed = await other.review(signer.client);
        assert(reviewed?.state === "absent", "confirmed current list for the same client");
        signer.fault("success");
        expect((await other.connect(signer.uri, "minimal", reviewed)).kind).not.toBe("completed");
        expect(new Set(signer.reservations).size).toBe(2);
        expect(signer.job().job_id !== original.job_id).toBe(true);
        expect(signer.trace.slice(5)).toEqual([
          "authorize",
          "prepare_relays",
          "authorize",
          "complete",
        ]);
      } finally {
        clock.mockRestore();
      }
      signer.muteOutcome(false);
      // A delayed result may settle the original operation but can never update the replacement.
      expect(await saveOutboundResult(a.db, signer.ref, old, { ...old, phase: "closed" })).toBe(
        true,
      );
      expect(await saveOutboundResult(a.db, signer.ref, old, { ...old, phase: "closed" })).toBe(
        false,
      );
      expect((await other.check(signer.client, true)).kind).toBe("completed");
      await b.log.reconcileOutbound?.();
      const final = await current(b.log);
      expect(final.pending.has(original.job_id)).toBe(false);
      expect(final.clients.get(signer.client)?.connected).toBe(true);
    }),
);

test.skipIf(!e2eEnabled)(
  "reapproval keeps the earlier reviewed job across a closed replacement",
  () =>
    scenario(async (fixture, a, b, accountId) => {
      const writer = await source(fixture, a, accountId, "no_complete_send");
      expect((await writer.journal.connect(writer.uri, "minimal")).kind).toBe("checking");
      const first = writer.job();
      writer.replaceOutcome((outcome) =>
        outcome.job_id === first.job_id
          ? Response.json({ error: { code: "unavailable" } }, { status: 503 })
          : undefined,
      );
      fixture.server.expireOutboundJob(first.job_id, writer.api.now() - 1);
      const clock = vi.spyOn(writer.api, "now").mockReturnValue(first.deadline + 1);
      const read = () => outboundResults(a.db, writer.ref, writer.signerKey);
      try {
        const journal = writer.reopen();
        const review = await journal.review(writer.client);
        assert(
          review?.state === "absent",
          "the user can review the current session before reapproving",
        );
        const unreachable = new URL(writer.uri);
        unreachable.searchParams.set("relay", "wss://127.0.0.1:1/relay");
        writer.fault("success");
        expect(await journal.connect(unreachable.toString(), "minimal", review)).toEqual({
          kind: "released",
          reason: "relays",
        });
        const second = writer.job();
        expect(second.job_id === first.job_id).toBe(false);
        expect(writer.trace.filter((step) => step === "prepare_relays")).toHaveLength(2);
        expect((await read())?.map(({ phase }) => phase)).toEqual(["closed", "checking"]);

        const reopened = writer.reopen();
        expect((await reopened.check(writer.client, true)).kind).toBe("released");
        const result = await reopened.connect(writer.uri, "minimal");
        const third = writer.job();
        expect(fixture.server.outboundResponseCount(third.job_id)).toBe(1);
        expect((await read())?.map(({ phase }) => phase)).toEqual([
          "completed",
          "closed",
          "checking",
        ]);
        expect(result.kind).toBe("completed");
        expect(new Set(writer.reservations).size).toBe(3);
        expect((await current(b.log)).pending.has(first.job_id)).toBe(true);
        await positions(b, writer.client, third.job_id, 1);
      } finally {
        clock.mockRestore();
      }
    }),
);

test.skipIf(!e2eEnabled)(
  "the old v2 decision allowlist stops page and worker catch-up until update",
  () =>
    scenario(async (fixture, a, b, accountId) => {
      const sourceA = await source(fixture, a, accountId, "success");
      const before = await current(b.log);
      expect((await sourceA.journal.connect(sourceA.uri, "minimal")).kind).toBe("completed");
      const after = await current(sourceA.log);
      const api = fixture.server.signed(b.key);
      const { signer_key: signerKey, user_key: userKey } = await devices(api);
      const store = new LogStore({
        db: b.db,
        origin: api.origin,
        accountId,
        deviceKey: b.key.publicKey,
      });
      const worker = new Signer({
        api,
        accountId,
        signerKey,
        userKey,
        db: b.db,
        wasm: fixture.wasm,
        log: b.reopen(),
      });
      legacyReader.enabled = true;
      try {
        expect(await b.log.catchUp()).toEqual({ result: "unavailable", reason: "verification" });
        await expect(
          worker.handlePush({ type: "sync", account_id: accountId, head: after.head.seq }),
        ).rejects.toThrow("unavailable");
        expect((await store.read())?.head).toEqual(before.head);
      } finally {
        legacyReader.enabled = false;
      }
      expect((await current(b.reopen())).head).toEqual(after.head);
      await expect(
        worker.handlePush({ type: "sync", account_id: accountId, head: after.head.seq }),
      ).resolves.toEqual({ kind: "handled" });
    }),
);

test.skipIf(!e2eEnabled)(
  "two outbound candidates remain unresolved in the published checkpoint",
  () =>
    scenario(async (fixture, a, b, accountId) => {
      const signer = await source(fixture, a, accountId, "success");
      expect((await signer.journal.connect(signer.uri, "minimal")).kind).toBe("completed");
      const { job_id: job } = signer.job();
      const initial = await current(signer.log);
      const original = [...(initial.shared?.historyCandidates.values() ?? [])].find(
        ({ record }) => record.jobId === job,
      );
      assert(original !== undefined);
      expect(
        (
          await signer.log.appendApproval?.(initial, {
            ...original.record,
            responseEventId: opId(),
          })
        )?.result,
      ).toBe("appended");
      await revokeDevice(fixture.server.signed(b.key), a.key.publicKey);
      await rotate(b.log, await rotationVersion(b.log, b.key.publicKey));
      const before = await current(b.log);
      expect(before.pending.get(job)?.originSeq).toBe(initial.pending.get(job)?.originSeq);
      expect(before.shared?.unreconciled?.has(job)).toBe(true);
      expect(before.shared?.historyCandidates.size).toBe(2);
      expect(before.shared?.history.has(job)).toBe(false);
      expect(before.clients.get(signer.client)?.connected).not.toBe(true);
      await b.log.reconcileOutbound?.();
      expect((await current(b.log)).head).toEqual(before.head);
    }),
);

test.skipIf(!e2eEnabled).each(["completed", "closed"] as const)(
  "a manual check can read retained %s just past the minimum retention",
  (phase) =>
    scenario(async (fixture, a, _b, accountId) => {
      const writer = await source(
        fixture,
        a,
        accountId,
        phase === "completed" ? "no_complete_reply" : "no_complete_send",
      );
      writer.muteOutcome(true);
      expect((await writer.journal.connect(writer.uri, "minimal")).kind).toBe("checking");
      const job = writer.job();
      if (phase === "closed") fixture.server.expireOutboundJob(job.job_id, writer.api.now() - 1);
      const journal = writer.reopen();
      const read = () => outboundResults(a.db, writer.ref, writer.signerKey);
      const checking = await read();
      expect(checking?.map((row) => row.phase)).toEqual(["checking"]);
      const clock = vi
        .spyOn(writer.api, "now")
        .mockReturnValue(job.deadline + outcomeRetention + 1);
      const lookup = vi.spyOn(Jobs.prototype, "outcome");
      try {
        expect((await journal.check(writer.client)).kind).toBe("unknown");
        expect(lookup).not.toHaveBeenCalled();
        expect((await journal.check(writer.client, true)).kind).toBe("unknown");
        expect(await read()).toEqual(checking);
        writer.muteOutcome(false);
        expect((await journal.check(writer.client, true)).kind).toBe(
          phase === "closed" ? "released" : "completed",
        );
        expect(lookup.mock.calls).toEqual([[job.job_id], [job.job_id]]);
        expect((await read())?.map((row) => row.phase)).toEqual([phase]);
        expect(writer.reservations).toHaveLength(1);
      } finally {
        clock.mockRestore();
        lookup.mockRestore();
      }
    }),
);

test.skipIf(!e2eEnabled)(
  "the result journal prunes superseded settlements while expired uncertainty remains fenced",
  () =>
    scenario(async (fixture, a, _b, accountId) => {
      const writer = await source(fixture, a, accountId, "success");
      const { client, ref, signerKey, journal, api } = writer;
      const save = saveOutboundResult.bind(undefined, a.db, ref);
      const read = () => outboundResults(a.db, ref, signerKey);
      const start = api.now() - outcomeRetention - 130;
      const makeReservation = async (at: number) => {
        const sending = {
          phase: "reserving",
          body: { op_id: opId(), account_id: accountId, client_key: client },
          owner: ref.key,
          origin: ref.origin,
          signer: signerKey,
          startedAt: at * 1000,
        } as const;
        const reserved = {
          ...sending,
          phase: "reserved",
          jobId: opId(),
          fence: 1,
          deadline: at + 120,
          started: true,
        } as const;
        expect(await save(undefined, sending)).toBe(true);
        expect(await save(sending, reserved)).toBe(true);
        return reserved;
      };
      const closed = { ...(await makeReservation(start)), phase: "closed" } as const;
      const older = await makeReservation(start + 1);
      const newest = await makeReservation(start + 2);
      const rows = await read();
      const sameJob = rows?.find(({ body }) => body.op_id === closed.body.op_id);
      assert(sameJob?.phase === "reserved");
      expect(await save(sameJob, closed)).toBe(true);

      await deleteSettledOutboundResults(a.db, ref, signerKey, [{ ...closed, fence: 2 }]);
      expect((await read())?.map(({ phase }) => phase)).toEqual(["reserved", "reserved", "closed"]);

      const lookup = vi.spyOn(Jobs.prototype, "outcome");
      const clock = vi.spyOn(api, "now").mockReturnValue(newest.deadline + outcomeRetention);
      try {
        await expect(journal.check(client, true)).resolves.toMatchObject({ kind: "unknown" });
        expect(lookup).toHaveBeenCalledExactlyOnceWith(newest.jobId);
        lookup.mockClear();
        clock.mockReturnValue(newest.deadline + outcomeRetention + 1);

        expect(await journal.list()).toHaveLength(1);
        await expect(journal.check(client, true)).resolves.toMatchObject({ kind: "unknown" });
        expect(lookup).toHaveBeenCalledExactlyOnceWith(newest.jobId);
        expect((await read())?.map(({ body }) => body.op_id)).toEqual([
          newest.body.op_id,
          older.body.op_id,
        ]);
        await expect(journal.connect(writer.uri, "minimal")).resolves.toMatchObject({
          kind: "unknown",
        });
        expect(writer.reservations).toHaveLength(0);
      } finally {
        clock.mockRestore();
        lookup.mockRestore();
      }
    }),
);

test.skipIf(!e2eEnabled)(
  "inbound waiting evidence can be carried when the author is revoked during an outage",
  () =>
    scenario(async (fixture, a, b, accountId) => {
      const sourceA = await source(fixture, a, accountId, "success");
      const { signer, api, log, signerKey } = sourceA;
      // The intake service refreshes its signer watches on a one-second tick.
      await delay(1100);
      const target = new URL(await signer.createBunkerUri({ signKinds: [], crypto: [] }));
      const secret = target.searchParams.get("secret");
      const relay = String(target.searchParams.get("relay"));
      assert(secret !== null, "bunker setup returned its one-use code");
      const caller = generateSecretKey();
      const pool = new SimplePool({ enablePing: false });
      try {
        const client = getPublicKey(caller);
        const jobs = new Jobs(api);
        const receive = async (method: string, params: string[]) => {
          const content = nip44.encrypt(
            JSON.stringify({ id: opId(), method, params }),
            nip44.utils.getConversationKey(caller, signerKey),
          );
          const event = finalizeEvent(
            {
              kind: 24133,
              tags: [["p", signerKey]],
              content,
              created_at: api.now(),
            },
            caller,
          );
          await Promise.any(pool.publish([relay], event));
          // The inbound job ID is the hash of the account and the Relay event.
          const id = createHash("sha256")
            .update(accountId + event.id, "hex")
            .digest("hex");
          await expect
            .poll(
              () =>
                jobs.outcome(id).catch((error: unknown) => {
                  if (!isApiError(error, "not_found")) throw error;
                }),
              { timeout: 12_000 },
            )
            .toMatchObject({ state: "open" });
          return { id, result: await signer.handleShared(await jobs.outcome(id)) };
        };
        expect((await receive("connect", [signerKey, secret])).result.kind).toBe("completed");
        const { id: job, result } = await receive("sign_event", [
          JSON.stringify({ kind: 1, created_at: api.now(), content: "waits", tags: [] }),
        ]);
        expect(result.kind).toBe("deferred");
        const snapshot = await current(log);
        const wait = [...(snapshot.shared?.pendingApprovals.values() ?? [])].find(
          ({ record }) => record.jobId === job,
        );
        assert(wait !== undefined);
        const { jobId, requestId, requestHash, approvalFence, displayHash, validUntilMax } =
          wait.record;
        expect(
          (
            await log.appendApproval?.(snapshot, {
              kind: "approval_choice",
              jobId,
              client,
              requestId,
              requestHash,
              approvalFence,
              displayHash,
              pendingSeq: wait.originSeq,
              pendingAuthor: wait.author,
              action: "always",
            })
          )?.result,
        ).toBe("appended");
        expect(
          (
            await log.appendApproval?.(await current(log), {
              kind: "job_history",
              jobId,
              client,
              executionFence: approvalFence,
              responseEventId: opId(),
              jobDeadline: validUntilMax,
              display: wait.record.display,
              mode: "manual",
              result: "ok",
            })
          )?.result,
        ).toBe("appended");
        const known = await current(b.log);
        await revokeDevice(fixture.server.signed(b.key), a.key.publicKey);
        const reader = b.reopen((input, init) =>
          new URL(requestUrl(input)).pathname.endsWith("/outcome")
            ? Promise.resolve(Response.json({ error: { code: "unavailable" } }, { status: 503 }))
            : fetch(input, init),
        );
        await rotate(reader, await rotationVersion(reader, b.key.publicKey));
        const carried = await current(reader);
        expect(carried.shared?.pendingApprovals).toEqual(known.shared?.pendingApprovals);
        expect(carried.shared?.choices).toEqual(known.shared?.choices);
        expect(carried.shared?.historyCandidates).toEqual(known.shared?.historyCandidates);
        expect(carried.shared?.unreconciled?.has(job)).toBe(true);
        // The open choice of the revoked device grants nothing.
        expect(carried.permissionsV2?.(client)?.signKinds).toEqual([]);
      } finally {
        caller.fill(0);
        pool.destroy();
      }
    }),
);
