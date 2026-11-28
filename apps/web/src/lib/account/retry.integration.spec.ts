import { fixtureCreateAccount } from "./integration-support.ts";
import {
  fixtureAccountWriter,
  fixtureOfferDevice,
  fixtureOfferReshare,
  fixtureRecipient,
} from "./integration-support.ts";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { opId } from "../api/index.ts";
import { listOps, loadPairingIdentity } from "../storage/index.ts";
import { freshFactory, tab } from "../storage/test-support.ts";
import {
  devices,
  InitialEnrollment,
  KitEnrollment,
  reshareOperation,
  storedSource,
} from "./index.ts";
import {
  available,
  dropReplies,
  expectSameBytes,
  rejectOnce,
  initial,
  launchDeviceServer,
  observePost,
  type DeviceServer,
} from "./integration-support.ts";

let fixture: DeviceServer;
beforeAll(async () => {
  if (available) fixture = await launchDeviceServer(6);
}, 15_000);
afterAll(async () => {
  if (available) await fixture?.close();
});

async function account(index: number, transport?: typeof fetch) {
  const { wasm, signed } = fixture;
  const db = tab(freshFactory());
  const key = wasm.DeviceKey.generate();
  const api = signed(key, transport);
  const id = await fixtureCreateAccount(db, api, key, opId(), "Browser", fixture.invite(index));
  return { db, key, api, id };
}

function expectSame(sent: Uint8Array[], times: number): void {
  expect(sent).toHaveLength(times);
  expect(expectSameBytes(sent)).toBe(true);
  for (const bytes of sent) bytes.fill(0);
}

test.skipIf(!available)(
  "DKG and stored answer replay their exact bytes after response loss",
  async () => {
    const dkg: Uint8Array[] = [];
    const checks: Uint8Array[] = [];
    const challenges: Uint8Array[] = [];
    const { db, key, api, id } = await account(
      0,
      dropReplies(
        "dkg_round2",
        dkg,
        2,
        dropReplies("storage_challenge", challenges, 1, dropReplies("storage_check", checks, 2)),
      ),
    );
    const scoped = await fixtureAccountWriter(db, api, key);
    const attempt = new InitialEnrollment(
      fixture.wasm,
      scoped.lease.writer,
      scoped.api,
      id,
      "user",
      opId(),
    );
    try {
      await expect(attempt.activate()).rejects.toMatchObject({ code: "network" });
      await expect(attempt.activate()).rejects.toMatchObject({ code: "network" });
      expect((await attempt.activate()).pairId).toMatch(/^[0-9a-f]{64}$/u);
      expectSame(dkg, 3);
      expectSame(checks, 3);
      expectSame(challenges, 2);
    } finally {
      await scoped.lease.end();
      attempt.free();
      key.free();
    }
  },
);

test.skipIf(!available)(
  "a lost DKG handle can recover its ticket, abandon it and start a new enrollment",
  async () => {
    const { db, key, api, id } = await account(1, dropReplies("dkg_round1", [], 2));
    const operation = opId();
    const scoped = await fixtureAccountWriter(db, api, key);
    const first = new InitialEnrollment(
      fixture.wasm,
      scoped.lease.writer,
      scoped.api,
      id,
      "user",
      operation,
    );
    await expect(first.activate()).rejects.toMatchObject({ code: "network" });
    const enrollmentId = first.enrollmentId;
    first.free();
    await scoped.lease.end();
    const next = await fixtureAccountWriter(db, api, key);
    const reopened = new InitialEnrollment(
      fixture.wasm,
      next.lease.writer,
      next.api,
      id,
      "user",
      operation,
    );
    expect(await reopened.resume()).toMatchObject({ enrollment_id: enrollmentId });
    await reopened.abandon();
    expect(await listOps(db)).toHaveLength(0);
    const replacement = new InitialEnrollment(
      fixture.wasm,
      next.lease.writer,
      next.api,
      id,
      "user",
      opId(),
    );
    try {
      await replacement.activate();
      expect(replacement.enrollmentId).not.toBe(enrollmentId);
    } finally {
      await next.lease.end();
      replacement.free();
      key.free();
    }
  },
);

test.skipIf(!available).each([
  ["check_failed", 422, 2],
  ["conflict", 409, 3],
] as const)(
  "a rejected storage answer (%s) restarts the challenge with a new operation ID",
  async (code, status, index) => {
    const challenges: unknown[] = [];
    const challenge = observePost("storage_challenge", ({ body, send }) => {
      challenges.push(body["op_id"]);
      return send();
    });
    const transport = observePost("storage_check", rejectOnce(code, status), challenge);
    const { db, key, api, id } = await account(index, transport);
    const scoped = await fixtureAccountWriter(db, api, key);
    const attempt = new InitialEnrollment(
      fixture.wasm,
      scoped.lease.writer,
      scoped.api,
      id,
      "user",
      opId(),
    );
    try {
      await expect(attempt.activate()).rejects.toMatchObject({ code });
      await attempt.activate();
      expect(challenges).toHaveLength(2);
      expect(challenges[1]).not.toBe(challenges[0]);
    } finally {
      await scoped.lease.end();
      attempt.free();
      key.free();
    }
  },
);

async function sourceAccount(index: number) {
  const entry = await account(index);
  const { wasm } = fixture;
  await initial(fixture, entry.key, entry.db, entry.id);
  const anchor = wasm.TrustAnchor.first(entry.id, entry.key.publicKey);
  const source = storedSource(wasm, entry.db, entry.key, entry.id, anchor.toBytes());
  anchor.free();
  return { ...entry, source };
}

test.skipIf(!available)(
  "reshare retries the stored contribution and sealed envelope byte for byte",
  async () => {
    const { wasm, signed } = fixture;
    const owner = await sourceAccount(4);
    const recipientKey = wasm.DeviceKey.generate();
    const recipient = await fixtureRecipient(
      wasm,
      tab(freshFactory()),
      signed(recipientKey),
      recipientKey,
      "browser",
    );
    const sent: Uint8Array[] = [];
    const api = signed(owner.key, dropReplies("reshare_contribution", sent, 2));
    const operation = reshareOperation();
    const invite = recipient.invite();
    const offer = () =>
      fixtureOfferReshare(
        wasm,
        owner.db,
        api,
        owner.source,
        invite,
        "Second",
        "browser",
        "user",
        operation,
      );
    try {
      await expect(offer()).rejects.toMatchObject({ code: "network" });
      const stored = (await listOps(owner.db)).find((op) => op.opId === operation.contributionId);
      expect(stored?.detail).toHaveLength(32);
      await offer();
      expectSame(sent, 3);
    } finally {
      recipient.free();
      recipientKey.free();
      owner.key.free();
    }
  },
);

test.skipIf(!available)(
  "kit activation retries B after A is active using the same read-back file",
  async () => {
    const { wasm, signed } = fixture;
    const owner = await sourceAccount(5);
    const key = wasm.DeviceKey.generate();
    const db = tab(freshFactory());
    let bUrl = "";
    const api = signed(
      key,
      observePost(
        "storage_check",
        rejectOnce("check_failed", 422, ({ url }) => url.endsWith(bUrl)),
      ),
    );
    const recipient = await fixtureRecipient(wasm, db, api, key, "recovery_kit");
    const attempt = new KitEnrollment(recipient);
    try {
      const offer = await fixtureOfferDevice(
        wasm,
        owner.db,
        owner.api,
        owner.source,
        recipient.invite(),
        "Kit",
        "recovery_kit",
        { user: reshareOperation(), signer: reshareOperation() },
      );
      bUrl = `/v1/enrollments/${offer.signer.enrollmentId}/messages`;
      let writes = 0;
      const save = (bytes: Uint8Array) => {
        writes += 1;
        return fixture.saveKit("retry-kit", bytes);
      };
      await expect(attempt.activate(save)).rejects.toMatchObject({ code: "check_failed" });
      const partial = (await devices(owner.api)).devices.find(
        (device) => device.device_key === key.publicKey,
      );
      expect(partial?.pairs.map((pair) => pair.pair_id)).toEqual([offer.user.pairId]);
      expect((await attempt.activate(save)).length).toBeGreaterThan(0);
      expect(writes).toBe(1);
      expect(await loadPairingIdentity(db, api.origin, key.publicKey)).toBeUndefined();
    } finally {
      attempt.free();
      recipient.free();
      key.free();
      owner.key.free();
    }
  },
);
