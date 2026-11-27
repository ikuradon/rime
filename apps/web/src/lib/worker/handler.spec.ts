/* oxlint-disable eslint/max-lines-per-function, typescript/no-unsafe-type-assertion -- 試験の差し替え（fake）と、describe の長さ */
import { describe, expect, it } from "vite-plus/test";
import type { PushMessage } from "@rime/api-types";
import { jobLockName, type ApprovalRequest } from "../ui/confirm-contract.ts";
import { NOTICE_ASK, NOTICE_JOB, NOTICE_UPDATE, jobTag, UPDATE_TAG } from "./notice.ts";
import { accountId, deviceKey, job, jobId, setup } from "./handler-support.ts";

const tick = (): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, 0);
  });

const request: ApprovalRequest = {
  accountId,
  jobId,
  client: "cc".repeat(32),
  deadline: 1500,
  request: {
    metadata: { name: "Secret Client", url: null, image: null },
    requestedPermissions: null,
  },
};

describe("job push", () => {
  it("shows the generic notice with the per-job tag before signing", async () => {
    const env = setup({
      session: () => ({
        handlePush: () => {
          env.log.push("sign");
          return Promise.resolve({ kind: "completed", eventId: "e" });
        },
      }),
    });
    await env.handler.handle(job);
    expect(env.log.slice(0, 4)).toEqual(["show", "lock", "open", "sign"]);
    const [first] = env.shown;
    expect(first?.options.tag).toBe(jobTag(accountId, jobId));
    expect(first?.options.body).toBe(NOTICE_JOB);
    // ロック画面には、クライアント名・内容・auth_url を出さない。
    expect(JSON.stringify(first)).not.toMatch(/auth_url|Secret/u);
    expect(first?.options.data).toEqual({
      url: `/confirm?account=${accountId}&job=${jobId}&deadline=2000`,
    });
  });

  it("replaces (does not stack) the notice on a repeated push of the same job", async () => {
    const env = setup();
    await env.handler.handle(job);
    await env.handler.handle(job);
    expect(new Set(env.shown.map((spec) => spec.options.tag)).size).toBe(1);
  });

  it("hands the job to the signer while holding the per-job lock, then clears the notice", async () => {
    const seen: PushMessage[] = [];
    const env = setup({
      session: () => ({
        handlePush: (message) => {
          seen.push(message);
          return Promise.resolve({ kind: "completed", eventId: "e" });
        },
      }),
    });
    await env.handler.handle(job);
    expect(seen).toEqual([job]);
    expect(env.lockNames).toEqual([jobLockName(accountId, jobId)]);
    expect(env.closed).toEqual([jobTag(accountId, jobId)]);
    expect(env.log.at(-2)).toBe("close");
  });

  it("does not process the job (and keeps the notice) when the page holds the lock", async () => {
    const env = setup({ locked: true });
    await env.handler.handle(job);
    expect(env.log).toEqual(["show"]);
    expect(env.closed).toEqual([]);
  });

  it("skips a concurrent duplicate of the same job", async () => {
    const gate = Promise.withResolvers<void>();
    let calls = 0;
    const env = setup({
      session: () => ({
        handlePush: async () => {
          calls += 1;
          await gate.promise;
          return { kind: "completed", eventId: "e" };
        },
      }),
    });
    const first = env.handler.handle(job);
    await Promise.resolve();
    await env.handler.handle(job);
    gate.resolve();
    await first;
    expect(calls).toBe(1);
  });

  it("still signs when the notification permission is missing", async () => {
    let signed = false;
    const env = setup({
      notificationFails: true,
      session: () => ({
        handlePush: () => {
          signed = true;
          return Promise.resolve({ kind: "completed", eventId: "e" });
        },
      }),
    });
    await env.handler.handle(job);
    expect(signed).toBe(true);
    expect(env.reports).toContain("notification");
  });

  it("does not throw when the signer fails, and releases the session", async () => {
    const env = setup({ session: () => ({ handlePush: () => Promise.reject(new Error("boom")) }) });
    await env.handler.handle(job);
    expect(env.reports).toContain("job");
    expect(env.log.at(-2)).toBe("close");
  });

  it("does not throw when opening the session fails", async () => {
    const env = setup({
      session: () => {
        throw new Error("no wasm");
      },
    });
    await env.handler.handle(job);
    expect(env.reports).toContain("push");
  });

  it("ignores a device that is not in an account (after showing the notice)", async () => {
    const env = setup({ session: () => null });
    await env.handler.handle(job);
    expect(env.shown).toHaveLength(1);
  });
});

describe("ask", () => {
  it("shows the confirm notice, shares the detail with the page and resolves on decide", async () => {
    const decided = Promise.withResolvers<void>();
    const outcome: unknown[] = [];
    const env = setup({
      session: (hooks) => ({
        handlePush: async () => {
          const approval = await hooks.approve(request, new AbortController().signal);
          outcome.push(approval);
          decided.resolve();
          return { kind: "completed", eventId: "e" };
        },
      }),
    });
    const running = env.handler.handle(job);
    await Promise.resolve();
    await tick();
    expect(env.shown.at(-1)?.options.body).toBe(NOTICE_ASK);
    expect(env.shown.at(-1)?.options.tag).toBe(jobTag(accountId, jobId));
    expect(JSON.stringify(env.shown)).not.toContain("Secret Client");
    // ページが取り寄せる。
    env.handler.receiveApproval({ type: "approval.get", accountId, jobId });
    expect(env.approval.at(-1)).toEqual({ type: "approval.pending", request });
    env.handler.receiveApproval({
      type: "approval.decide",
      accountId,
      jobId,
      approval: { kind: "deny" },
    });
    expect(env.approval.at(-1)).toEqual({ type: "approval.accepted", accountId, jobId });
    await decided.promise;
    await running;
    expect(outcome).toEqual([{ kind: "deny" }]);
  });

  it("closes the prompt on the page when the deadline passes (signal abort)", async () => {
    const controller = new AbortController();
    const env = setup({
      session: (hooks) => ({
        handlePush: () => {
          void hooks.approve(request, controller.signal);
          return Promise.resolve({ kind: "released" });
        },
      }),
    });
    await env.handler.handle(job);
    controller.abort();
    expect(env.approval.at(-1)).toEqual({
      type: "approval.closed",
      accountId,
      jobId,
      reason: "expired",
    });
    expect(env.handler.hub.has(accountId, jobId)).toBe(false);
  });

  it("sends the closed notice to the page before the lock is released, and nothing after", async () => {
    const controller = new AbortController();
    const env = setup({
      session: (hooks) => ({
        handlePush: () => {
          void hooks.approve(request, controller.signal);
          controller.abort();
          return Promise.resolve({ kind: "released" });
        },
      }),
    });
    await env.handler.handle(job);
    expect(env.log.indexOf("channel:approval.closed")).toBeGreaterThan(env.log.indexOf("lock"));
    expect(env.log.indexOf("channel:approval.closed")).toBeLessThan(env.log.indexOf("unlock"));
    expect(
      env.log.slice(env.log.indexOf("unlock") + 1).some((entry) => entry.startsWith("channel:")),
    ).toBe(false);
  });

  it("does not answer approval.get while the job is processed but no detail exists yet", async () => {
    const gate = Promise.withResolvers<void>();
    const env = setup({
      session: () => ({
        handlePush: async () => {
          await gate.promise;
          return { kind: "released" };
        },
      }),
    });
    const running = env.handler.handle(job);
    await tick();
    env.handler.receiveApproval({ type: "approval.get", accountId, jobId });
    expect(env.approval).toEqual([]);
    gate.resolve();
    await running;
    env.handler.receiveApproval({ type: "approval.get", accountId, jobId });
    expect(env.approval.at(-1)).toEqual({
      type: "approval.closed",
      accountId,
      jobId,
      reason: "unknown",
    });
  });
});

describe("other pushes", () => {
  it("sync: always shows a notice, catches up through the signer and tells the pages", async () => {
    const seen: PushMessage[] = [];
    const env = setup({
      session: () => ({
        handlePush: (message) => {
          seen.push(message);
          return Promise.resolve({ kind: "handled" });
        },
      }),
    });
    const sync: PushMessage = { type: "sync", account_id: accountId, head: 7 };
    await env.handler.handle(sync);
    expect(env.shown[0]?.options).toMatchObject({ body: NOTICE_UPDATE, tag: UPDATE_TAG });
    expect(seen).toEqual([sync]);
    expect(env.account).toEqual([{ type: "sync" }]);
  });

  it("devices_changed: shows a notice and tells the pages without opening a session", async () => {
    const env = setup();
    await env.handler.handle({ type: "devices_changed", account_id: accountId });
    expect(env.log).toEqual(["show"]);
    expect(env.account).toEqual([{ type: "devices_changed" }]);
  });

  it("enrollment: shows a notice and tells the pages without opening a session", async () => {
    const env = setup();
    await env.handler.handle({ type: "enrollment", enrollment_id: "ee".repeat(32) });
    expect(env.log).toEqual(["show"]);
    expect(env.account).toEqual([{ type: "enrollment" }]);
  });

  it("revoked for this device: applies the revocation and tells the pages", async () => {
    const seen: PushMessage[] = [];
    const env = setup({
      session: () => ({
        applyRevoked: (message) => {
          seen.push(message);
          return Promise.resolve("handled");
        },
      }),
    });
    const revoked: PushMessage = { type: "revoked", account_id: accountId, device_key: deviceKey };
    await env.handler.handle(revoked);
    expect(seen).toEqual([revoked]);
    expect(env.account).toEqual([{ type: "revoked" }]);
  });

  it("revoked for another key: ignored, pages are not told", async () => {
    const env = setup({ session: () => ({ applyRevoked: () => Promise.resolve("ignored") }) });
    await env.handler.handle({
      type: "revoked",
      account_id: accountId,
      device_key: "ee".repeat(32),
    });
    expect(env.account).toEqual([]);
    expect(env.shown).toHaveLength(1);
  });

  it("revoked: a failing lookup does not throw", async () => {
    const env = setup({ session: () => ({ applyRevoked: () => Promise.reject(new Error("x")) }) });
    await env.handler.handle({ type: "revoked", account_id: accountId, device_key: deviceKey });
    expect(env.reports).toContain("revoked");
    expect(env.log.at(-1)).toBe("close");
  });

  it("an unreadable payload still shows a notice and does nothing else", async () => {
    const env = setup();
    await env.handler.handle({ type: "nope" });
    await env.handler.handle(null);
    expect(env.shown).toHaveLength(2);
    expect(env.log).toEqual(["show", "show"]);
  });

  it("does not break when the notification is refused", async () => {
    const env = setup({ notificationFails: true });
    await env.handler.handle({ type: "devices_changed", account_id: accountId });
    expect(env.account).toEqual([{ type: "devices_changed" }]);
  });
});
