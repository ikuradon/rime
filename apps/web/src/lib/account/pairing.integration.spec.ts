import { fixtureCreateAccount } from "./integration-support.ts";
import { RecipientEnrollment } from "./index.ts";
import {
  fixtureOfferDevice,
  fixtureOfferReshare,
  fixtureRecipient,
  resumeFixtureRecipient,
} from "./integration-support.ts";
import { afterAll, beforeAll, expect, test, vi } from "vite-plus/test";
import { opId } from "../api/index.ts";
import { loadPairingIdentity } from "../storage/index.ts";
import { freshFactory, tab } from "../storage/test-support.ts";
import {
  openCurrentDevice,
  pairingInvite,
  pendingEnrollments,
  reshareOperation,
  storedSource,
} from "./index.ts";
import {
  available,
  initial,
  launchDeviceServer,
  observePost,
  replyError,
  requestUrl,
  type DeviceServer,
} from "./integration-support.ts";

let fixture: DeviceServer;
beforeAll(async () => {
  if (available) fixture = await launchDeviceServer();
}, 15_000);
afterAll(async () => {
  if (available) await fixture?.close();
});

const operations = () => ({ user: reshareOperation(), signer: reshareOperation() });
const db = () => tab(freshFactory());

async function owner(server: DeviceServer, index: number) {
  const { wasm, signed } = server;
  const key = wasm.DeviceKey.generate();
  const storage = db();
  const api = signed(key);
  const account = await fixtureCreateAccount(
    storage,
    api,
    key,
    opId(),
    "Owner",
    server.invite(index),
  );
  await initial(server, key, storage, account);
  const anchor = wasm.TrustAnchor.first(account, key.publicKey);
  const source = storedSource(wasm, storage, key, account, anchor.toBytes());
  anchor.free();
  return { key, storage, api, source };
}

test.skipIf(!available)("expired and foreign-origin invites are rejected", () => {
  const { wasm, signed } = fixture;
  const key = wasm.DeviceKey.generate();
  const pairing = new RecipientEnrollment(wasm, db(), signed(key), key, "browser");
  try {
    const invite = pairing.invite();
    expect(() => pairingInvite(invite, "https://another.example")).toThrow("invalid_request");
    vi.spyOn(Date, "now").mockReturnValue(pairing.inviteUntil);
    expect(() => pairing.invite()).toThrow("enrollment_closed");
  } finally {
    vi.restoreAllMocks();
    pairing.free();
    key.free();
  }
});

async function prepareAbandonedBrowser(
  server: DeviceServer,
  source: Awaited<ReturnType<typeof owner>>,
) {
  const factory = freshFactory();
  const storage = tab(factory);
  const { wasm, signed } = server;
  const key = wasm.DeviceKey.generate();
  const transport = observePost("storage_check", () =>
    Promise.resolve(replyError("check_failed", 422)),
  );
  const recipient = await fixtureRecipient(wasm, storage, signed(key, transport), key, "browser");
  try {
    const original = await fixtureOfferDevice(
      wasm,
      source.storage,
      source.api,
      source.source,
      recipient.invite(),
      "New",
      "browser",
      operations(),
    );
    await expect(recipient.confirmBrowser("user")).rejects.toMatchObject({ code: "check_failed" });
    return { factory, original };
  } finally {
    await recipient.releaseLease();
    recipient.free();
    key.free();
    storage.close();
  }
}

function pairingAttempt(
  restart: Awaited<ReturnType<typeof RecipientEnrollment.restartSigner>>,
): RecipientEnrollment {
  if (restart.status !== "pairing") throw new Error("Expected a fresh pairing");
  return restart.attempt;
}

test.skipIf(!available)(
  "reload with an inactive A abandons both pending enrollments and clears the completed pin",
  async () => {
    const { wasm, signed } = fixture;
    const d1 = await owner(fixture, 0);
    const { factory, original } = await prepareAbandonedBrowser(fixture, d1);
    const storage = tab(factory);
    const key = await openCurrentDevice(wasm, storage);
    const api = signed(key);
    const restart = await resumeFixtureRecipient(wasm, storage, api, key);
    const attempt = pairingAttempt(restart);
    try {
      expect((await pendingEnrollments(api)).enrollments).toHaveLength(0);
      const replacement = await fixtureOfferDevice(
        wasm,
        d1.storage,
        d1.api,
        d1.source,
        attempt.invite(),
        "New",
        "browser",
        operations(),
      );
      expect(replacement.user.enrollmentId).not.toBe(original.user.enrollmentId);
      expect(replacement.signer.enrollmentId).not.toBe(original.signer.enrollmentId);
      expect((await attempt.finishBrowser()).user.pairId).toBe(replacement.user.pairId);
      expect(await loadPairingIdentity(storage, api.origin, key.publicKey)).toBeUndefined();
      expect(await resumeFixtureRecipient(wasm, storage, api, key)).toEqual({
        status: "active",
      });
    } finally {
      attempt.free();
      key.free();
      d1.key.free();
      storage.close();
    }
  },
);

async function crossAccountTransport(
  local: DeviceServer,
  foreign: DeviceServer,
  key: Parameters<DeviceServer["signed"]>[0],
): Promise<typeof fetch> {
  const { enrollments: localEntries } = await pendingEnrollments(local.signed(key));
  const { enrollments: foreignEntries } = await pendingEnrollments(foreign.signed(key));
  const a = localEntries.find((entry) => entry.purpose === "user");
  const b = foreignEntries.find((entry) => entry.purpose === "signer");
  if (!a || !b) throw new Error("Missing test enrollment");
  return (input, options) => {
    const path = new URL(requestUrl(input)).pathname;
    if (path === "/v1/devices/self/enrollments") {
      return Promise.resolve(Response.json({ enrollments: [a, b] }));
    }
    if (path === `/v1/enrollments/${b.enrollment_id}/new-device`)
      return foreign.forward(input, options);
    return fetch(input, options);
  };
}

function offerTestBundle(
  wasm: DeviceServer["wasm"],
  source: Awaited<ReturnType<typeof owner>>,
  invite: string,
  purpose: "user" | "signer",
) {
  return fixtureOfferReshare(
    wasm,
    source.storage,
    source.api,
    source.source,
    invite,
    "New",
    "browser",
    purpose,
    reshareOperation(),
  );
}

test.skipIf(!available)(
  "one pairing refuses two authenticated bundles from different accounts",
  async () => {
    const foreign = await launchDeviceServer(1);
    const { wasm, signed } = fixture;
    const key = wasm.DeviceKey.generate();
    let transport: typeof fetch = fetch;
    const pairing = await fixtureRecipient(
      wasm,
      db(),
      signed(key, (input, options) => transport(input, options)),
      key,
      "browser",
    );
    const invite = pairing.invite();
    try {
      const [a, b] = await Promise.all([owner(fixture, 1), owner(foreign, 0)]);
      try {
        await offerTestBundle(wasm, a, invite, "user");
        await offerTestBundle(wasm, b, invite, "signer");
        transport = await crossAccountTransport(fixture, foreign, key);
        await expect(pairing.prepare()).rejects.toMatchObject({
          code: "invalid_response",
          message: "invalid_response",
        });
      } finally {
        a.key.free();
        b.key.free();
      }
    } finally {
      pairing.free();
      key.free();
      await foreign.close();
    }
  },
  30_000,
);
