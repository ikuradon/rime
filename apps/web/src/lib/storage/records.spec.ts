import { describe, expect, it } from "vite-plus/test";

import {
  deleteEnrollment,
  loadEnrollment,
  saveEnrollmentContribution,
  saveEnrollmentEnvelope,
} from "./enrollments.ts";
import { appendKnownShare, listKnownShares } from "./known-shares.ts";
import { completeOp, listOps, loadOp, saveOp } from "./ops.ts";
import { bytes, freshFactory, hex, tab, testWriter } from "./test-support.ts";

const share = (byte: number): string => hex(byte, 33);

describe("enrollment contributions", () => {
  const id = hex(0x55);

  it("the first saved contribution is the one every retry gets", async () => {
    const connection = tab(freshFactory());
    const first = await saveEnrollmentContribution(testWriter(connection), id, {
      forServer: bytes(1),
      forNewDevice: bytes(2),
    });
    const retry = await saveEnrollmentContribution(testWriter(connection), id, {
      forServer: bytes(9),
      forNewDevice: bytes(9),
    });
    expect(retry.forServer).toEqual(bytes(1));
    expect(retry.forNewDevice).toEqual(bytes(2));
    expect(retry.createdAt).toBe(first.createdAt);
    expect((await loadEnrollment(connection, id))?.forServer).toEqual(bytes(1));
  });

  it("two tabs computing different contributions at once end up with one", async () => {
    const factory = freshFactory();
    const [a, b] = await Promise.all([
      saveEnrollmentContribution(testWriter(tab(factory)), id, {
        forServer: bytes(1),
        forNewDevice: bytes(1),
      }),
      saveEnrollmentContribution(testWriter(tab(factory)), id, {
        forServer: bytes(2),
        forNewDevice: bytes(2),
      }),
    ]);
    expect(a.forServer).toEqual(b.forServer);
  });

  it("fixes the sealed envelope on first save, and discards everything at the end", async () => {
    const connection = tab(freshFactory());
    await expect(saveEnrollmentEnvelope(testWriter(connection), id, bytes(7))).rejects.toThrow(
      /no such/u,
    );
    await saveEnrollmentContribution(testWriter(connection), id, {
      forServer: bytes(1),
      forNewDevice: bytes(2),
    });
    expect(await saveEnrollmentEnvelope(testWriter(connection), id, bytes(7))).toEqual(bytes(7));
    expect(await saveEnrollmentEnvelope(testWriter(connection), id, bytes(8))).toEqual(bytes(7));
    expect((await loadEnrollment(connection, id))?.envelope).toEqual(bytes(7));
    await deleteEnrollment(testWriter(connection), id);
    expect(await loadEnrollment(connection, id)).toBeNull();
  });
});

describe("known shares", () => {
  const account = hex(0x66);

  it("only grows, ignores repeats, and is kept per account", async () => {
    const connection = tab(freshFactory());
    await appendKnownShare(testWriter(connection), account, share(2));
    await appendKnownShare(testWriter(connection), account, share(1));
    await appendKnownShare(testWriter(connection), account, share(2));
    await appendKnownShare(testWriter(connection), hex(0x77), share(3));
    expect(await listKnownShares(connection, account)).toEqual([share(1), share(2)]);
    expect(await listKnownShares(connection, hex(0x77))).toEqual([share(3)]);
  });

  it("rejects a malformed share", async () => {
    await expect(appendKnownShare(testWriter(tab(freshFactory())), account, "zz")).rejects.toThrow(
      /verifying share/u,
    );
  });
});

describe("op ids", () => {
  const op = hex(0x88);

  it("stay until completed, and a retry reuses the first record", async () => {
    const connection = tab(freshFactory());
    const first = await saveOp(testWriter(connection), op, {
      kind: "create_account",
      detail: bytes(1),
    });
    const again = await saveOp(testWriter(connection), op, { kind: "other" });
    expect(again.kind).toBe("create_account");
    expect(again.createdAt).toBe(first.createdAt);
    expect(await loadOp(connection, op)).toEqual(first);
    expect(await listOps(connection)).toHaveLength(1);
    await completeOp(testWriter(connection), op);
    expect(await loadOp(connection, op)).toBeNull();
    expect(await listOps(connection)).toHaveLength(0);
  });
});
