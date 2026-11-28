/* oxlint-disable eslint/max-lines-per-function -- 試験の差し替え（fake）と、describe の長さ */
import { describe, expect, it } from "vite-plus/test";
import type { PushMessage } from "@rime/api-types";
import { NOTICE_UPDATE, UPDATE_TAG } from "./notice.ts";
import { accountId, deviceKey, setup } from "./handler-support.ts";

describe("other pushes", () => {
  it.each([
    { protocol: 1, reservations: 0 },
    { protocol: 2, reservations: 1 },
  ])(
    "reserves update cleanup in protocol 2 without delaying pages ($protocol)",
    async ({ protocol, reservations }) => {
      const instances: string[] = [];
      const journal = Promise.withResolvers<void>();
      const reserveUpdate = (instance: string) => {
        instances.push(instance);
        return journal.promise;
      };
      // oxlint-disable-next-line vitest/no-conditional-in-test -- wire the protocol under test
      const env = setup({ reserveUpdate: protocol === 2 ? reserveUpdate : undefined });
      await env.handler.handle({ type: "sync", account_id: accountId, head: 7 });
      expect(env.shown).toHaveLength(1);
      expect(instances).toHaveLength(reservations);
      expect(env.closed).toEqual([]);
      expect(env.account).toEqual([{ type: "sync" }]);
      journal.resolve();
    },
  );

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

  it("devices_changed: refreshes the device list first, then tells the pages", async () => {
    const env = setup({
      session: () => ({
        refreshDevices: () => {
          env.log.push("refresh");
          return Promise.resolve();
        },
      }),
    });
    await env.handler.handle({ type: "devices_changed", account_id: accountId });
    expect(env.log).toEqual(["show", "open", "refresh", "close"]);
    expect(env.account).toEqual([{ type: "devices_changed" }]);
  });

  it("devices_changed: a failing refresh (or no account) still tells the pages", async () => {
    const failing = setup({
      session: () => ({ refreshDevices: () => Promise.reject(new Error("x")) }),
    });
    await failing.handler.handle({ type: "devices_changed", account_id: accountId });
    expect(failing.reports).toContain("devices");
    expect(failing.account).toEqual([{ type: "devices_changed" }]);
    const none = setup({ session: () => null });
    await none.handler.handle({ type: "devices_changed", account_id: accountId });
    expect(none.account).toEqual([{ type: "devices_changed" }]);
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
