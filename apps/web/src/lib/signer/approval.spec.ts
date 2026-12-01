import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { ApiClient } from "../api/index.ts";
import { ask } from "./approval.ts";
import { Jobs } from "./jobs.ts";
import { NoReply, type Approval } from "./request.ts";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(100_000);
});
afterEach(() => {
  vi.useRealTimers();
});

function waiting(expiresAt: number) {
  const leaseId = "ab".repeat(32);
  const job = {
    job_id: "bc".repeat(32),
    deadline: 120,
    lease: { lease_id: leaseId, fence: 1, expires_at: expiresAt },
  };
  const renewed = { ...job.lease, expires_at: job.deadline };
  const transport = vi.fn<typeof fetch>(() =>
    Promise.resolve(Response.json({ step: "renew_lease", lease: renewed })),
  );
  const api = new ApiClient(
    "https://rime.example",
    1,
    { publicKey: leaseId, signRequest: () => "test" },
    transport,
  );
  const decision = Promise.withResolvers<Approval>();
  const result = ask(
    new Jobs(api),
    { api, accountId: "cd".repeat(32), approve: () => decision.promise },
    job,
    "de".repeat(32),
    { metadata: null, requestedPermissions: null },
  );
  return { decision, job, result, transport };
}

test("renews once and waits to the job deadline when the server caps the extension", async () => {
  const { result, transport } = waiting(115);
  const ended = result.catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(15_000);
  expect(transport).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(await ended).toBeInstanceOf(NoReply);
  expect(transport).toHaveBeenCalledTimes(1);
});

test("a lease already capped by the job deadline still accepts a late decision", async () => {
  const { decision, result, transport } = waiting(120);
  await vi.advanceTimersByTimeAsync(19_000);
  decision.resolve({ kind: "deny" });
  await expect(result).resolves.toEqual({ kind: "deny" });
  expect(transport).not.toHaveBeenCalled();
});
