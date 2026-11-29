import { fixtureCreateAccount } from "./integration-support.ts";
import { afterAll, beforeAll, expect, test, vi } from "vite-plus/test";
import { opId } from "../api/index.ts";
import { listOps, STORES, type DbSource } from "../storage/index.ts";
import { onSuccess, transact } from "../storage/db.ts";
import { freshFactory, tab } from "../storage/test-support.ts";
import { nsecOf } from "../storage/wasm-support.ts";
import {
  cancelTransfer,
  completeTransfer,
  devices,
  InitialEnrollment,
  transfers,
  transferStatus,
} from "./index.ts";
import {
  available,
  dropReplies,
  expectSameBytes,
  fixtureAccountWriter,
  launchDeviceServer,
  observePost,
  replyError,
  type DeviceServer,
} from "./integration-support.ts";

let fixture: DeviceServer;
beforeAll(async () => {
  if (available) fixture = await launchDeviceServer(8);
}, 15_000);
afterAll(async () => {
  if (available) await fixture?.close();
});

function nsec(marker: number): string {
  const key = new Uint8Array(32);
  key[31] = marker;
  return nsecOf(key);
}

async function assertNoPrivateImport(db: DbSource): Promise<void> {
  const decoder = new TextDecoder();
  const ops = await listOps(db);
  const privateBody = /"(?:for_server|invite_code|proof|dkg_round2)"\s*[:,}]/u;
  expect(
    ops.some(({ detail }) => detail !== null && privateBody.test(decoder.decode(detail))),
  ).toBe(false);
  const count = await transact(db, [STORES.enrollments], "readonly", 0, (tx, done) => {
    onSuccess(tx.objectStore(STORES.enrollments).count(), done);
  });
  expect(count).toBe(0);
}

// oxlint-disable-next-line eslint/max-lines-per-function -- Keep fixture enrollment and its replacement lease together.
async function importer(index: number, capture?: (db: DbSource) => typeof fetch) {
  const { wasm, signed } = fixture;
  const db = tab(freshFactory());
  const key = wasm.DeviceKey.generate();
  const client = signed(key, capture?.(db));
  const account = await fixtureCreateAccount(
    db,
    client,
    key,
    opId(),
    "Import",
    fixture.invite(index),
  );
  let { lease, api } = await fixtureAccountWriter(db, client, key);
  let attempt = new InitialEnrollment(wasm, lease.writer, api, account, "user", opId(), "import");
  return {
    account,
    get attempt() {
      return attempt;
    },
    db,
    get api() {
      return api;
    },
    async reopen() {
      const operation = attempt.operation;
      attempt.free();
      await lease.end();
      ({ lease, api } = await fixtureAccountWriter(db, client, key));
      attempt = new InitialEnrollment(
        wasm,
        lease.writer,
        api,
        account,
        "user",
        operation,
        "import",
      );
    },
    key,
    async signer() {
      const signer = new InitialEnrollment(wasm, lease.writer, api, account, "signer", opId());
      try {
        await signer.activate();
      } finally {
        signer.free();
      }
    },
    async close() {
      await lease.end();
      attempt.free();
      key.free();
      db.close();
    },
  };
}

test.skipIf(!available)(
  "import request retries in memory and never puts the server share in IndexedDB",
  async () => {
    const sent: Uint8Array[] = [];
    const replay = dropReplies("import_shares", sent, 1);
    const owner = await importer(0, (db) =>
      observePost(
        "import_shares",
        async (post) => {
          await assertNoPrivateImport(db);
          return post.send();
        },
        replay,
      ),
    );
    try {
      await owner.attempt.activate(nsec(6));
      expect(sent).toHaveLength(2);
      expect(expectSameBytes(sent)).toBe(true);
      await assertNoPrivateImport(owner.db);
    } finally {
      for (const bytes of sent) bytes.fill(0);
      await owner.close();
    }
  },
);

test.skipIf(!available)(
  "failed storage checks and explicit cancellation leave no server share for imports",
  async () => {
    const failed = await importer(1, (db) =>
      observePost("storage_check", async () => {
        await assertNoPrivateImport(db);
        return replyError("check_failed", 422);
      }),
    );
    try {
      await expect(failed.attempt.activate(nsec(7))).rejects.toMatchObject({
        code: "check_failed",
      });
      // Abandon the page with a pending server record.
      await failed.reopen();
      await assertNoPrivateImport(failed.db);
      await failed.attempt.abandon();
      await assertNoPrivateImport(failed.db);
    } finally {
      await failed.close();
    }
    const cancelled = await importer(2, (db) =>
      observePost("storage_challenge", async () => {
        await assertNoPrivateImport(db);
        return replyError("conflict", 409);
      }),
    );
    try {
      await expect(cancelled.attempt.activate(nsec(8))).rejects.toMatchObject({ code: "conflict" });
      await cancelled.attempt.cancel();
      await assertNoPrivateImport(cancelled.db);
    } finally {
      await cancelled.close();
    }
  },
);

function enrollment(attempt: InitialEnrollment): string {
  if (attempt.enrollmentId === undefined) throw new Error("No enrollment ticket");
  return attempt.enrollmentId;
}

function loseImportAndFirstCancel(copies: Uint8Array[]): typeof fetch {
  const importTransport = observePost("import_shares", async ({ bytes, send }) => {
    copies.push(bytes);
    const response = await send();
    await response.body?.cancel();
    throw new Error("import response lost");
  });
  let cancels = 0;
  return observePost(
    "cancel",
    ({ send }) => {
      cancels += 1;
      return cancels === 1 ? Promise.reject(new Error("cancel unavailable")) : send();
    },
    importTransport,
  );
}

test.skipIf(!available)(
  "explicit cancellation wipes an unacknowledged import even when its RPC fails",
  async () => {
    const copies: Uint8Array[] = [];
    const owner = await importer(7, () => loseImportAndFirstCancel(copies));
    const calls = vi.spyOn(owner.api, "sendBytes");
    try {
      await expect(owner.attempt.activate(nsec(11))).rejects.toMatchObject({ code: "network" });
      const original = calls.mock.calls.find(([, target]) => target.endsWith("/messages"))?.[2];
      expect(original?.some((byte) => byte !== 0)).toBe(true);
      expect(copies).toHaveLength(2);
      expect(copies.every((copy) => copy.every((byte) => byte === 0))).toBe(true);

      const cancellation = owner.attempt.cancel();
      expect(original?.every((byte) => byte === 0)).toBe(true);
      await expect(cancellation).rejects.toMatchObject({ code: "network" });
      await assertNoPrivateImport(owner.db);
      await expect(owner.attempt.activate(nsec(11))).rejects.toMatchObject({
        code: "enrollment_closed",
      });
      await expect(owner.attempt.requestTakeover(nsec(11))).rejects.toMatchObject({
        code: "enrollment_closed",
      });

      await owner.attempt.abandon();
      expect(await listOps(owner.db)).toHaveLength(0);
      expect(copies).toHaveLength(2);
    } finally {
      calls.mockRestore();
      await owner.close();
    }
  },
);

test.skipIf(!available)(
  "an existing owner can see and cancel a takeover while an unrelated key cannot",
  async () => {
    const owner = await importer(3);
    const next = await importer(4);
    try {
      const a = await owner.attempt.activate(nsec(9));
      await owner.signer();
      await expect(next.attempt.activate(nsec(9))).rejects.toMatchObject({ code: "key_in_use" });
      await assertNoPrivateImport(next.db);
      const ticket = await next.attempt.requestTakeover();
      const id = enrollment(next.attempt);
      expect(await transferStatus(next.api, id)).toMatchObject({
        state: "pending",
        user_key: a.groupKey,
      });
      expect((await transfers(owner.api)).outgoing.map((transfer) => transfer.transfer_id)).toEqual(
        [ticket.transfer.transfer_id],
      );
      await expect(transferStatus(owner.api, id)).rejects.toMatchObject({ code: "forbidden" });
      expect(await completeTransfer(next.api, id)).toMatchObject({ state: "pending" });
      expect(await cancelTransfer(owner.api, ticket.transfer.transfer_id)).toMatchObject({
        state: "cancelled",
      });
      expect(await transferStatus(next.api, id)).toMatchObject({ state: "cancelled" });
      expect((await devices(owner.api)).user_key).toBe(a.groupKey);
      await assertNoPrivateImport(next.db);
    } finally {
      await owner.close();
      await next.close();
    }
  },
);

test.skipIf(!available)(
  "an eligible takeover completes and activates the new account's stored pair",
  async () => {
    const previous = await importer(5);
    const next = await importer(6);
    try {
      // A exists without an active device.
      const a = await previous.attempt.activate(nsec(10));
      await expect(next.attempt.activate(nsec(10))).rejects.toMatchObject({ code: "key_in_use" });
      await assertNoPrivateImport(next.db);
      const ticket = await next.attempt.requestTakeover();
      const id = enrollment(next.attempt);
      expect(await completeTransfer(next.api, id)).toMatchObject({
        state: "completed",
        user_key: a.groupKey,
      });
      expect(await transferStatus(next.api, id)).toMatchObject({ state: "completed" });
      expect(await next.attempt.activate()).toMatchObject({ groupKey: a.groupKey });
      await next.signer();
      expect(await devices(next.api)).toMatchObject({
        account_id: next.account,
        user_key: a.groupKey,
      });
      expect(ticket.enrollment_id).toBe(id);
      await assertNoPrivateImport(next.db);
    } finally {
      await previous.close();
      await next.close();
    }
  },
);
