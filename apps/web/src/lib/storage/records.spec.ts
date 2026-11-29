import { duringRegistration, RegistrationBusy } from "./ownership.ts";
import { describe, expect, it } from "vite-plus/test";

import { deleteEnrollment, loadEnrollment, saveEnrollmentContribution } from "./enrollments.ts";
import { appendKnownShare, listKnownShares } from "./known-shares.ts";
import { completeOp, listOps, loadOp, saveOp } from "./ops.ts";
import { bytes, freshFactory, hex, tab } from "./test-support.ts";

const origin = "https://rime.example";
type Scope = "kit-offer" | "kit-receive";
const owned = <T>(
  db: ReturnType<typeof tab>,
  kind: Scope,
  fn: Parameters<typeof duringRegistration<T>>[2],
) => duringRegistration(db, { kind, origin, expected: null }, fn);

const share = (byte: number): string => hex(byte, 33);

describe("enrollment contributions", () => {
  const id = hex(0x55);

  it("the first saved contribution is the one every retry gets", async () => {
    const connection = tab(freshFactory());
    await owned(connection, "kit-offer", async (writer) => {
      const first = await saveEnrollmentContribution(writer, id, {
        forServer: bytes(1),
        envelope: bytes(2),
      });
      const retry = await saveEnrollmentContribution(writer, id, {
        forServer: bytes(9),
        envelope: bytes(9),
      });
      expect(retry.forServer).toEqual(bytes(1));
      expect(retry.envelope).toEqual(bytes(2));
      expect(retry.createdAt).toBe(first.createdAt);
      expect((await loadEnrollment(connection, id))?.forServer).toEqual(bytes(1));
    });
  });

  it("commits the sealed envelope and discards it after enrollment", async () => {
    const db = tab(freshFactory());
    await owned(db, "kit-offer", async (writer) => {
      await saveEnrollmentContribution(writer, id, { forServer: bytes(1), envelope: bytes(7) });
      expect((await loadEnrollment(writer, id))?.envelope).toEqual(bytes(7));
      await deleteEnrollment(writer, id);
      expect(await loadEnrollment(writer, id)).toBeNull();
    });
  });

  it("allows just one concurrent supplier and returns the fixed contribution to its successor", async () => {
    const factory = freshFactory();
    const first = tab(factory);
    const second = tab(factory);
    const contribute = (db: typeof first, value: number) =>
      owned(db, "kit-offer", (writer) =>
        saveEnrollmentContribution(writer, id, { forServer: bytes(value), envelope: bytes(value) }),
      );
    const results = await Promise.allSettled([contribute(first, 1), contribute(second, 2)]);
    expect(results[0]?.status).toBe("fulfilled");
    expect(results[1]).toHaveProperty("reason.name", RegistrationBusy.name);
    expect(await contribute(second, 2)).toEqual(await loadEnrollment(first, id));
    expect(await loadEnrollment(second, id)).toMatchObject({
      forServer: bytes(1),
      envelope: bytes(1),
    });
  });
});

describe("known shares", () => {
  const account = hex(0x66);

  it("only grows, ignores repeats, and is kept per account", async () => {
    const connection = tab(freshFactory());
    await duringRegistration(
      connection,
      { kind: "offer", origin: "https://rime.example" },
      async (writer) => {
        await appendKnownShare(writer, account, share(2));
        await appendKnownShare(writer, account, share(1));
        await appendKnownShare(writer, account, share(2));
        await appendKnownShare(writer, hex(0x77), share(3));
      },
    );
    expect(await listKnownShares(connection, account)).toEqual([share(1), share(2)]);
    expect(await listKnownShares(connection, hex(0x77))).toEqual([share(3)]);
  });

  it("rejects a malformed share", async () => {
    await expect(appendKnownShare(tab(freshFactory()), account, "zz")).rejects.toThrow(
      /verifying share/u,
    );
  });
});

describe("op ids", () => {
  const op = hex(0x88);

  it("stay until completed, and a retry reuses the first record", async () => {
    const connection = tab(freshFactory());
    await owned(connection, "kit-receive", async (writer) => {
      const first = await saveOp(writer, op, { kind: "create_account", detail: bytes(1) });
      const again = await saveOp(writer, op, { kind: "other" });
      expect(again.kind).toBe("create_account");
      expect(again.createdAt).toBe(first.createdAt);
      expect(await loadOp(writer, op)).toEqual(first);
      expect(await listOps(writer)).toHaveLength(1);
      await completeOp(writer, op);
      expect(await loadOp(writer, op)).toBeNull();
      expect(await listOps(writer)).toHaveLength(0);
    });
  });
});
