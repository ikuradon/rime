/* oxlint-disable eslint/max-lines-per-function, typescript/no-unsafe-type-assertion, typescript/no-unsafe-assignment -- 実 Signer・実 ask を fake の通信・通知・ロックにつなぐ試験 */
import type { JobClaim } from "@rime/api-types";
import { describe, expect, it, vi } from "vite-plus/test";
import { ask } from "../signer/approval.ts";
import { Signer, type SignerOptions, type SignerWasm } from "../signer/index.ts";
import type { Jobs } from "../signer/jobs.ts";
import { freshFactory, hex, tab } from "../storage/test-support.ts";
import type { ApprovalRequest } from "../ui/confirm-contract.ts";
import { ServerClock } from "./clock.ts";
import { ClockedApi } from "./clocked-api.ts";
import { setup } from "./handler-support.ts";

const accountId = hex(4);
const jobId = hex(5);
const origin = "https://rime.example";
const message = { type: "job", job_id: jobId, account_id: accountId, deadline: 5000 } as const;

function failing(status: number, code: string): typeof fetch {
  return () => Promise.resolve(Response.json({ error: { code } }, { status }));
}

const held =
  (status = 409): typeof fetch =>
  () =>
    Promise.resolve(
      Response.json({ error: { code: "conflict", retry_after_ms: 30_000 } }, { status }),
    );

/** 実 Signer を、claim が失敗する fake の通信につなぐ（claim に失敗するので wasm・ログは使われない）。 */
function realSigner(transport: typeof fetch, clock: ServerClock, watching = jobId) {
  const api = new ClockedApi(
    clock,
    origin,
    1,
    { publicKey: hex(11), signRequest: () => "test authorization" },
    transport,
    origin,
    watching,
  );
  const db = tab(freshFactory());
  const signer = new Signer({
    api,
    accountId,
    userKey: hex(3),
    signerKey: hex(2),
    db,
    log: {} as never,
    wasm: {} as SignerWasm,
  });
  return { api, signer };
}

describe("T7/T14 with the real Signer: the server says the job is over", () => {
  it("clears the initial notice when another device holds the lease, without closing the job", async () => {
    const clock = new ServerClock();
    clock.set(1000, Date.now());
    const real = realSigner(held(), clock);
    const env = setup({
      session: () => ({
        handlePush: (m) => real.signer.handlePush(m),
        jobEnded: () => real.api.jobEnded,
        claimHeld: () => real.api.claimHeld,
        outcome: () => real.api.outcome(jobId),
      }),
    });
    await env.handler.handle(message);
    expect(env.shown).toHaveLength(1);
    expect(env.closed).toEqual([env.shown[0]?.options.tag]);
    expect(env.approval.map((m) => m.type)).toEqual(["approval.released"]);
  });

  it("leaves the current notice alone on a conflict from another job or a later step", async () => {
    const clock = new ServerClock();
    const { api } = realSigner(held(), clock);
    await api.request("POST", `/v1/jobs/${hex(6)}/claim`, {}).catch(() => {});
    await api.request("POST", `/v1/jobs/${jobId}/steps`, {}).catch(() => {});
    await api.request("POST", `/v1/jobs/${jobId}/extra/claim`, {}).catch(() => {});
    expect(api.claimHeld).toBe(false);
  });

  it("requires status 409 as well as the held response body", async () => {
    const { api } = realSigner(held(502), new ServerClock());
    await expect(api.request("POST", `/v1/jobs/${jobId}/claim`, {})).rejects.toMatchObject({
      status: 502,
      code: "conflict",
    });
    expect(api.claimHeld).toBe(false);
  });

  it.each(["lease_lost", "conflict"])(
    "%s can be taken over, so it stays released (T6)",
    async (code) => {
      const clock = new ServerClock();
      clock.set(1000, Date.now());
      const real = realSigner(failing(409, code), clock);
      const env = setup({
        session: () => ({
          handlePush: (m) => real.signer.handlePush(m),
          jobEnded: () => real.api.jobEnded,
          claimHeld: () => real.api.claimHeld,
          outcome: () => real.api.outcome(jobId),
        }),
      });
      await env.handler.handle(message);
      expect(env.approval).toEqual([
        { type: "approval.released", accountId, jobId, attempt: expect.any(String) },
      ]);
      expect(env.closed).toEqual([]);
    },
  );
});

describe("T6 with the real ClockedApi: another job's outcome is not a reason to close this job (L19)", () => {
  it("a 404 for job B's outcome while processing job A leaves A released", async () => {
    const clock = new ServerClock();
    clock.set(1000, Date.now());
    const other = hex(6);
    const real = realSigner(failing(404, "not_found"), clock, jobId);
    const env = setup({
      session: () => ({
        handlePush: async () => {
          await real.api.request("GET", `/v1/jobs/${other}/outcome`).catch(() => {});
          return { kind: "ignored" };
        },
        jobEnded: () => real.api.jobEnded,
        outcome: () => real.api.outcome(jobId),
      }),
    });
    await env.handler.handle(message);
    expect(real.api.jobEnded).toBe(false);
    expect(env.approval).toEqual([
      { type: "approval.released", accountId, jobId, attempt: expect.any(String) },
    ]);
    expect(env.closed).toEqual([]);
  });

  it("A's own not_found / job_closed still counts", async () => {
    const clock = new ServerClock();
    clock.set(1000, Date.now());
    const real = realSigner(failing(404, "not_found"), clock, jobId);
    await real.api.request("POST", `/v1/jobs/${jobId}/claim`, {}).catch(() => {});
    expect(real.api.jobEnded).toBe(true);
  });
});

const request: ApprovalRequest = {
  accountId,
  jobId,
  client: hex(1),
  deadline: 4000,
  request: { metadata: null, requestedPermissions: null },
};

function realAsk() {
  const jobs = {
    step: (_id: string, body: { lease: unknown }) => Promise.resolve({ lease: body.lease }),
  } as unknown as Jobs;
  const job = {
    job_id: jobId,
    deadline: 5000,
    lease: { lease_id: hex(7), fence: 1, expires_at: 5000 },
  } as unknown as JobClaim;
  return (approve: NonNullable<SignerOptions["approve"]>) =>
    ask(
      jobs,
      { api: { now: () => 1000 }, approve, accountId } as unknown as SignerOptions,
      job,
      request.client,
      request.request,
    );
}

describe("T4/T5 with the real ask: a notification that is slow to show", () => {
  it("delivers the user's decision to the signer even while showNotification is pending (review 5)", async () => {
    const outcomes: string[] = [];
    const stuck = Promise.withResolvers<void>();
    const env = setup({
      holdAsk: stuck.promise,
      session: (hooks) => ({
        handlePush: async () => {
          const approval = await realAsk()(hooks.approve);
          outcomes.push(approval.kind);
          return { kind: "completed", eventId: "e" };
        },
      }),
    });
    const original = env.handler;
    const running = original.handle(message);
    await vi.waitFor(() => {
      expect(env.approval.some((m) => m.type === "approval.pending")).toBe(true);
    });
    original.receiveApproval({
      type: "approval.decide",
      accountId,
      jobId,
      attempt: (env.approval.findLast((m) => m.type === "approval.pending") as { attempt: string })
        .attempt,
      approval: { kind: "deny" },
    });
    await running;
    expect(outcomes).toEqual(["deny"]);
    expect(env.approval.map((m) => m.type)).toEqual([
      "approval.pending",
      "approval.accepted",
      "approval.closed",
    ]);
    // 表示が終わる前に、一般と確認の両方を片付けの対象にする。
    expect(env.closed).toHaveLength(2);
    stuck.resolve();
  });
});
