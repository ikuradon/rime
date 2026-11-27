/* oxlint-disable eslint/max-lines-per-function, typescript/no-unsafe-type-assertion -- 試験の差し替え（fake）と、describe の長さ */
import { describe, expect, it } from "vite-plus/test";
import type { PushMessage } from "@rime/api-types";
import { jobLockName } from "../ui/confirm-contract.ts";
import { NOTICE_JOB, jobTag } from "./notice.ts";
import { accountId, job, jobId, setup } from "./handler-support.ts";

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
    expect(env.log.indexOf("close")).toBeLessThan(env.log.indexOf("unlock"));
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
    expect(env.log.indexOf("close")).toBeLessThan(env.log.indexOf("unlock"));
  });

  it("does not throw when opening the session fails", async () => {
    const env = setup({
      session: () => {
        throw new Error("no wasm");
      },
    });
    await env.handler.handle(job);
    expect(env.reports).toContain("job");
    expect(env.free()).toBe(true);
  });

  it("ignores a device that is not in an account (after showing the notice)", async () => {
    const env = setup({ session: () => null });
    await env.handler.handle(job);
    expect(env.shown).toHaveLength(1);
  });
});
