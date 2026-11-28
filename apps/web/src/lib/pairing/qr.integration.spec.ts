/* oxlint-disable vitest/no-conditional-in-test, typescript/no-unsafe-type-assertion, eslint/max-lines-per-function, import/max-dependencies -- 実サーバとの結合の試験 */
import { afterEach, beforeEach, expect, test } from "vite-plus/test";
import {
  RecipientEnrollment,
  devices,
  inviteTarget,
  pairingInvite,
  restartPairingState,
} from "../account/index.ts";
import {
  available,
  launchDeviceServer,
  type DeviceServer,
} from "../account/integration-support.ts";
import { offerToRecipient } from "./offer.ts";
import { newOwner } from "./integration-support.ts";
import { enrollmentStarts, newRecipient, tap } from "./sas-support.ts";
import { Trial } from "./trial.ts";
import { testWriter } from "../storage/test-support.ts";

let fixture: DeviceServer;

beforeEach(async () => {
  if (available) fixture = await launchDeviceServer(2);
}, 20_000);
afterEach(async () => {
  if (available) await fixture?.close();
});

function qrOffer(
  owner: Awaited<ReturnType<typeof newOwner>>,
  trial: Trial,
  invite: string,
  fetcher?: typeof fetch,
) {
  return offerToRecipient(
    {
      wasm: fixture.wasm,
      db: owner.profile.db,
      api: fixture.signed(owner.key, fetcher),
      source: owner.source,
      trial,
    },
    {
      target: inviteTarget(fixture.wasm, owner.key, pairingInvite(invite, fixture.publicOrigin)),
      name: "QR phone",
    },
  );
}

test.skipIf(!available)(
  "QR: both devices run under the same trial rules and A/B reach active on D2",
  async () => {
    const owner = await newOwner(fixture, 0);
    const recipient = newRecipient(fixture);
    const api2 = fixture.signed(recipient.key);
    const trial2 = await Trial.acquire(recipient.profile.env(), "d2", recipient.key.publicKey);
    await trial2.begin("qr");
    const attempt = new RecipientEnrollment(
      fixture.wasm,
      testWriter(recipient.profile.db),
      api2,
      recipient.key,
      "browser",
      { guard: () => trial2.guard() },
    );
    const trial1 = await Trial.acquire(owner.profile.env(), "d1", owner.key.publicKey);
    await trial1.begin("qr");
    const offer = await qrOffer(owner, trial1, attempt.invite());
    expect(offer).toMatchObject({ kind: "started", purposes: ["user", "signer"] });
    const done = await attempt.finishBrowser();
    expect(done.senderKey).toBe(owner.key.publicKey);
    const list = await devices(fixture.signed(owner.key));
    expect(
      list.devices.find((device) => device.device_key === recipient.key.publicKey)?.state,
    ).toBe("active");
    if (offer.kind === "started") await offer.finish();
    await trial1.close("done");
    await trial2.close("done");
    attempt.free();
    // QR spends no SAS start
    const { loadSasBudget } = await import("../storage/index.ts");
    expect(await loadSasBudget(owner.profile.db, fixture.publicOrigin, "d1")).toBeUndefined();
    expect(await loadSasBudget(recipient.profile.db, fixture.publicOrigin, "d2")).toBeUndefined();
  },
  30_000,
);

test.skipIf(!available)(
  "QR: after A is saved and the page reloads, a pinned QR session takes B only; D1 posts no new A",
  async () => {
    const owner = await newOwner(fixture, 0);
    const recipient = newRecipient(fixture);
    const api2 = fixture.signed(recipient.key);
    const watch = tap();
    const first = new RecipientEnrollment(
      fixture.wasm,
      testWriter(recipient.profile.db),
      api2,
      recipient.key,
      "browser",
    );
    const trial1 = await Trial.acquire(owner.profile.env(), "d1", owner.key.publicKey);
    await trial1.begin("qr");
    await qrOffer(owner, trial1, first.invite(), watch.fetcher);
    await first.confirmBrowser("user");
    first.free();
    await trial1.close("tab closed");

    const state = await restartPairingState(
      fixture.wasm,
      testWriter(recipient.profile.db),
      api2,
      recipient.key,
      true,
    );
    if (state.status !== "pairing" || state.pin === undefined) throw new Error("expected kept A");
    const pinned = await RecipientEnrollment.withPin(
      fixture.wasm,
      testWriter(recipient.profile.db),
      api2,
      recipient.key,
      state.pin,
    );
    const trial2 = await Trial.acquire(owner.profile.env(), "d1", owner.key.publicKey);
    await trial2.begin("qr");
    const retry = await qrOffer(owner, trial2, pinned.invite(), watch.fetcher);
    expect(retry).toMatchObject({ kind: "started", purposes: ["signer"] });
    const purposes = enrollmentStarts(watch.seen).map(
      (request) => (JSON.parse(request.body ?? "{}") as { spec: { purpose: string } }).spec.purpose,
    );
    expect(purposes.toSorted()).toEqual(["signer", "signer", "user"]);
    const done = await pinned.finishBrowser();
    expect(done.user.pairId).toBe(state.pin.user.pairId);
    await trial2.close("done");
    pinned.free();
  },
  30_000,
);

test.skipIf(!available)(
  "a recipient that is already complete is reported, not re-enrolled",
  async () => {
    const owner = await newOwner(fixture, 0);
    const recipient = newRecipient(fixture);
    const attempt = new RecipientEnrollment(
      fixture.wasm,
      testWriter(recipient.profile.db),
      fixture.signed(recipient.key),
      recipient.key,
      "browser",
    );
    const trial = await Trial.acquire(owner.profile.env(), "d1", owner.key.publicKey);
    await trial.begin("qr");
    const invite = attempt.invite();
    await qrOffer(owner, trial, invite);
    await attempt.finishBrowser();
    const watch = tap();
    await trial.close("done");
    const again = await Trial.acquire(owner.profile.env(), "d1", owner.key.publicKey);
    await again.begin("qr");
    // settles the finished records, then finds A and B active
    await expect(qrOffer(owner, again, invite, watch.fetcher)).resolves.toMatchObject({
      kind: "complete",
      recipientKey: recipient.key.publicKey,
    });
    expect(enrollmentStarts(watch.seen)).toHaveLength(0);
    await again.close("done");
    attempt.free();
  },
);

test.skipIf(!available)(
  "B-only: a B that carries another trust anchor than the retained A's is refused",
  async () => {
    const owner = await newOwner(fixture, 0);
    const recipient = newRecipient(fixture);
    const api2 = fixture.signed(recipient.key);
    const first = new RecipientEnrollment(
      fixture.wasm,
      testWriter(recipient.profile.db),
      api2,
      recipient.key,
      "browser",
    );
    const trial1 = await Trial.acquire(owner.profile.env(), "d1", owner.key.publicKey);
    await trial1.begin("qr");
    await qrOffer(owner, trial1, first.invite());
    await first.confirmBrowser("user");
    first.free();
    await trial1.close("tab closed");
    const state = await restartPairingState(
      fixture.wasm,
      testWriter(recipient.profile.db),
      api2,
      recipient.key,
      true,
    );
    if (state.status !== "pairing" || state.pin === undefined) throw new Error("expected kept A");
    const pinned = await RecipientEnrollment.withPin(
      fixture.wasm,
      testWriter(recipient.profile.db),
      api2,
      recipient.key,
      state.pin,
    );
    // D1 keeps its keys but carries a different anchor in the new B
    const other = fixture.wasm.TrustAnchor.first(
      owner.accountId,
      fixture.wasm.DeviceKey.generate().publicKey,
    );
    const swapped = { ...owner, source: { ...owner.source, anchor: other.toBytes() } };
    other.free();
    const trial2 = await Trial.acquire(owner.profile.env(), "d1", owner.key.publicKey);
    await trial2.begin("qr");
    await qrOffer(swapped, trial2, pinned.invite());
    await expect(pinned.prepare()).rejects.toMatchObject({ code: "invalid_response" });
    await trial2.close("done");
    pinned.free();
  },
  30_000,
);
