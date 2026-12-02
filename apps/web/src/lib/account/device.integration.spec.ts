import { fixtureCreateAccount } from "./integration-support.ts";
// oxlint-disable eslint/max-lines -- End-to-end device, rotation and recovery scenarios share the real server.
import {
  fixtureOfferDevice,
  fixtureOfferReshare,
  fixtureFinishReshare,
  fixtureRecipient,
  resumeFixtureRecipient,
} from "./integration-support.ts";
import { afterAll, beforeAll, expect, test, vi } from "vite-plus/test";
import { opId } from "../api/index.ts";
import { readShare } from "../storage/index.ts";
import { freshFactory, tab } from "../storage/test-support.ts";
import { NSEC } from "../storage/wasm-support.ts";
import {
  accountReady,
  applyOwnRevocation,
  cancelRevocation,
  devices,
  KitEnrollment,
  openCurrentDevice,
  recoverySource,
  reshareOperation,
  revokeDevice,
  storedSource,
} from "./index.ts";

import {
  available,
  initial,
  launchDeviceServer,
  loseFirstAccountReply,
} from "./integration-support.ts";

// Preserve the API 1 fixtures when exercising product entry points.
vi.hoisted(() => {
  vi.stubEnv("VITE_RIME_JOB_PROTOCOL", "1");
});

const db = () => tab(freshFactory());
const operations = () => ({ user: reshareOperation(), signer: reshareOperation() });
const persist = { persist: () => Promise.resolve(true) };

let fixture: Awaited<ReturnType<typeof launchDeviceServer>>;
beforeAll(async () => {
  if (available) fixture = await launchDeviceServer();
}, 15_000);
afterAll(async () => {
  if (available) await fixture?.close();
});

type Owner = Awaited<ReturnType<typeof createOwner>>;

async function createOwner() {
  const { wasm, signed } = fixture;
  const owner = wasm.DeviceKey.generate();
  const ownerDb = db();
  const ownerApi = signed(owner);
  const invitation = fixture.invite(0);
  expect(await ownerApi.server()).toMatchObject({ registration: "invite" });
  const sent: { authorization: string | null; body: unknown }[] = [];
  const accountOp = opId();
  const account = await fixtureCreateAccount(
    ownerDb,
    signed(owner, loseFirstAccountReply(sent)),
    owner,
    accountOp,
    "Owner",
    invitation,
  );
  expect(sent).toHaveLength(2);
  expect(sent[0]?.body).toEqual(sent[1]?.body);
  expect(sent[0]?.authorization).not.toEqual(sent[1]?.authorization);
  await expect(
    ownerApi.request("POST", "/v1/accounts", {
      device_key: owner.publicKey,
      device_name: "Changed",
      invite_code: invitation,
      op_id: accountOp,
    }),
  ).rejects.toMatchObject({ code: "conflict", status: 409 });
  await initial(fixture, owner, ownerDb, account);
  expect(await accountReady(ownerApi, account, persist)).toBe(true);
  const anchor = wasm.TrustAnchor.first(account, owner.publicKey);
  const source = storedSource(wasm, ownerDb, owner, account, anchor.toBytes());
  anchor.free();

  return { owner, ownerDb, ownerApi, source };
}

async function exerciseBrowser({ ownerDb, ownerApi, source }: Owner): Promise<void> {
  const { wasm, signed } = fixture;
  const secondary = wasm.DeviceKey.generate();
  const secondaryDb = db();
  const secondaryApi = signed(secondary);
  const pairing = await fixtureRecipient(wasm, secondaryDb, secondaryApi, secondary, "browser");
  const add = operations();
  const offered = await fixtureOfferDevice(
    wasm,
    ownerDb,
    ownerApi,
    source,
    pairing.invite(),
    "Second",
    "browser",
    add,
  );
  const paired = await pairing.finishBrowser(persist);
  expect(paired.user.pairId).toBe(offered.user.pairId);
  expect(paired.signer.pairId).toBe(offered.signer.pairId);
  await fixtureFinishReshare(ownerDb, ownerApi, offered.user.enrollmentId, add.user);
  await fixtureFinishReshare(ownerDb, ownerApi, offered.signer.enrollmentId, add.signer);
  const beforeRevoke = await devices(ownerApi);
  expect(await revokeDevice(ownerApi, secondary.publicKey)).toMatchObject({ state: "revoked" });
  await expect(devices(secondaryApi)).rejects.toMatchObject({ code: "forbidden", status: 403 });
  expect(await applyOwnRevocation(wasm, secondaryDb, secondaryApi, beforeRevoke)).toMatchObject({
    applied: true,
    kept: [],
  });
  expect(await readShare(secondaryDb, paired.user.pairId)).toBeNull();
  expect(await readShare(secondaryDb, paired.signer.pairId)).toBeNull();
  pairing.free();
  secondary.free();
}

async function kitFrom(
  owner: Owner,
  api = owner.ownerApi,
  d1 = owner.source,
  storage = owner.ownerDb,
) {
  const { wasm, signed } = fixture;
  const key = wasm.DeviceKey.generate();
  const recipient = await fixtureRecipient(wasm, db(), signed(key), key, "recovery_kit");
  const attempt = new KitEnrollment(recipient);
  const ops = operations();
  const offeredKit = await fixtureOfferDevice(
    wasm,
    storage,
    api,
    d1,
    recipient.invite(),
    "Kit",
    "recovery_kit",
    ops,
  );
  await expect(attempt.activate((file) => Promise.resolve(file.slice(1)))).rejects.toThrow(
    "storage",
  );
  expect(
    (await devices(owner.ownerApi)).devices.find((device) => device.device_key === key.publicKey)
      ?.state,
  ).toBe("enrolling");
  const bytes = await attempt.activate((data) => fixture.saveKit(`kit-${key.publicKey}`, data));
  await fixtureFinishReshare(storage, api, offeredKit.user.enrollmentId, ops.user);
  await fixtureFinishReshare(storage, api, offeredKit.signer.enrollmentId, ops.signer);
  const generation = recipient.kitGeneration();
  const id = key.publicKey;
  attempt.free();
  recipient.free();
  key.free();
  return { id, bytes, generation };
}
async function rotateKits(owner: Owner) {
  const { ownerApi } = owner;
  const { wasm, publicOrigin, forward } = fixture;
  const kit1 = await kitFrom(owner);
  const kit2 = await kitFrom(owner);
  const grace = (await devices(ownerApi)).devices.find(
    (device) => device.device_key === kit1.id,
  )?.revocation_at;
  expect(grace).toBeGreaterThan(ownerApi.now() + 71 * 3600);
  const secondKit = await recoverySource(wasm, publicOrigin, kit2.bytes, forward);
  const kit3 = await kitFrom(owner, secondKit.api, secondKit.source, db());
  const afterRotate = await devices(ownerApi);
  expect(afterRotate.current_kit_generation).toBe(kit3.generation);
  expect(afterRotate.devices.find((device) => device.device_key === kit1.id)).toMatchObject({
    state: "revocation_pending",
    revocation_at: grace,
  });
  expect(afterRotate.devices.find((device) => device.device_key === kit2.id)).toMatchObject({
    state: "revoked",
  });
  secondKit.source.key.free();
  const kit = await recoverySource(wasm, publicOrigin, kit1.bytes, forward);
  await cancelRevocation(kit.api, kit1.id);
  expect((await devices(ownerApi)).current_kit_generation).toBe(kit3.generation);
  expect(await revokeDevice(ownerApi, kit1.id)).toMatchObject({ state: "revocation_pending" });

  return { kit, kitId: kit1.id };
}

async function startRecovery(kit: Awaited<ReturnType<typeof recoverySource>>) {
  const { wasm, signed } = fixture;
  const factory = freshFactory();
  const previous = tab(factory);
  const newKey = wasm.DeviceKey.generate();
  const newPairing = await fixtureRecipient(wasm, previous, signed(newKey), newKey, "browser");
  const recoveryDb = db();
  const originalOps = operations();
  const original = await fixtureOfferDevice(
    wasm,
    recoveryDb,
    kit.api,
    kit.source,
    newPairing.invite(),
    "Recovered",
    "browser",
    originalOps,
  );
  expect(await newPairing.confirmBrowser("user")).toBe(original.user.pairId);
  await newPairing.releaseLease().finally(() => {
    newPairing.free();
  });
  newKey.free();
  previous.close();

  return { factory, recoveryDb, original, originalOps };
}

async function recoverAfterReload(kit: Awaited<ReturnType<typeof recoverySource>>, kitId: string) {
  const { wasm, signed } = fixture;
  const { factory, recoveryDb, original, originalOps } = await startRecovery(kit);
  const reopened = tab(factory);
  const sameKey = await openCurrentDevice(wasm, reopened);
  const restart = await resumeFixtureRecipient(wasm, reopened, signed(sameKey), sameKey);
  if (restart.status !== "pairing") throw new Error("Expected partial pairing");
  const restarted = restart.attempt;
  const newOp = reshareOperation();
  const replacement = await fixtureOfferReshare(
    wasm,
    recoveryDb,
    kit.api,
    kit.source,
    restarted.invite(),
    "Recovered",
    "browser",
    "signer",
    newOp,
  );
  expect(replacement.enrollmentId).not.toBe(original.signer.enrollmentId);
  const recovered = await restarted.finishBrowser(persist);
  expect(recovered.user.pairId).toBe(original.user.pairId);
  expect(recovered.signer.pairId).toBe(replacement.pairId);
  expect(
    (await devices(signed(sameKey))).devices.find(
      (device) => device.device_key === sameKey.publicKey,
    )?.state,
  ).toBe("active");
  const revocation = await revokeDevice(kit.api, kitId);
  await fixtureFinishReshare(recoveryDb, kit.api, original.user.enrollmentId, originalOps.user);
  await fixtureFinishReshare(recoveryDb, kit.api, original.signer.enrollmentId, originalOps.signer);
  await fixtureFinishReshare(recoveryDb, kit.api, replacement.enrollmentId, newOp);
  restarted.free();
  sameKey.free();
  kit.source.key.free();
  return revocation;
}

test.skipIf(!available)(
  "DKG, durable replay, paired browser revocation, kit rotation and recovery with a fresh B after reload",
  async () => {
    const owner = await createOwner();
    try {
      await exerciseBrowser(owner);
      const { kit, kitId } = await rotateKits(owner);
      expect(await recoverAfterReload(kit, kitId)).toMatchObject({ state: "revoked" });
    } finally {
      owner.owner.free();
    }
  },
  30_000,
);

test.skipIf(!available)(
  "nsec import with B DKG and typed registration and request failures",
  async () => {
    const { wasm, signed } = fixture;
    const denied = wasm.DeviceKey.generate();
    await expect(
      fixtureCreateAccount(db(), signed(denied), denied, opId(), "No invite"),
    ).rejects.toMatchObject({ code: "registration_closed", status: 403 });
    await expect(
      fixtureCreateAccount(db(), signed(denied), denied, opId(), "Wrong invite", "invalid"),
    ).rejects.toMatchObject({ code: "invite_invalid", status: 403 });
    await expect(
      signed(denied).request("POST", "/v1/accounts", { bytes: "X".repeat(65_536) }),
    ).rejects.toMatchObject({ code: "body_too_large" });
    await expect(signed(denied).request("GET", "/v1/devices?secret=never")).rejects.toMatchObject({
      code: "invalid_request",
    });
    denied.free();
    const key = wasm.DeviceKey.generate();
    const storage = db();
    const id = await fixtureCreateAccount(
      storage,
      signed(key),
      key,
      opId(),
      "Imported",
      fixture.invite(1),
    );
    const { user } = await initial(fixture, key, storage, id, NSEC);
    expect(await devices(signed(key))).toMatchObject({ account_id: id, user_key: user.groupKey });
    key.free();
  },
  15_000,
);
