import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from "vite-plus/test";
import {
  available,
  launchDeviceServer,
  observePost,
  rejectOnce,
  type DeviceServer,
} from "../account/integration-support.ts";
import { devices } from "../account/index.ts";
import { boot } from "./account-flow.ts";
import { Registration } from "./registration-flow.ts";
import { approveClient, listClients, restrictClient } from "./clients.ts";
import {
  addSecondBrowser,
  required,
  browser,
  connectClient,
  registerOwner,
  storage,
  stubStorage,
} from "./flow-support.ts";
import { pollJoining, startJoining } from "./device-flow.ts";
import { generationOf, revoke, settingsOf, shownAt } from "./session-support.ts";
import { pageSigner } from "./signer.ts";

let server: DeviceServer;
beforeAll(async () => {
  if (available) server = await launchDeviceServer(3);
}, 15_000);
afterAll(async () => {
  if (available) await server?.close();
});
beforeEach(stubStorage);
afterEach(() => {
  vi.unstubAllGlobals();
});

test.skipIf(!available)(
  "register, then add a second browser through the screens' functions",
  async () => {
    const owner = await registerOwner(server, 0);
    expect(storage.has("rime.registration")).toBe(false);
    const second = await addSecondBrowser(server, owner);
    expect(second.accountId).toBe(owner.accountId);
    const bunker = await pageSigner(owner).createBunkerUri();
    expect(bunker.startsWith(`bunker://${owner.identity.signer.groupKey}`)).toBe(true);
    expect(bunker).toContain("secret=");
  },
  60_000,
);

test.skipIf(!available)(
  "waiting for an offer is not an error while the server does not know the key",
  async () => {
    const rt = await browser(server);
    const joining = await startJoining(rt);
    expect(joining).not.toBeNull();
    expect(await pollJoining(rt, required(joining, "an attempt").attempt)).toBeNull();
  },
);

test.skipIf(!available)(
  "renewing a legacy QR in the same document keeps the reserved device",
  async () => {
    const rt = await browser(server);
    const first = required(await startJoining(rt), "first QR");
    const key = first.attempt.key.publicKey;
    await first.attempt.releaseLease();
    first.attempt.free();
    first.attempt.key.free();
    const second = required(await startJoining(rt), "replacement QR");
    try {
      expect(second.attempt.key.publicKey).toBe(key);
      expect(second.invite).not.toBe(first.invite);
    } finally {
      await second.attempt.releaseLease();
      second.attempt.free();
      second.attempt.key.free();
      rt.db.close();
    }
  },
);

test.skipIf(!available)(
  "block and unblock a client with the settings functions, then revoke a browser",
  async () => {
    const owner = await registerOwner(server, 2);
    const second = await addSecondBrowser(server, owner);
    const client = second.key.publicKey;
    const settings = settingsOf(owner);
    await connectClient(owner, client);
    expect((await listClients(settings)).find((row) => row.client === client)).toMatchObject({
      connected: true,
      blocked: false,
    });

    await restrictClient(settings, client, "block", 0);
    expect((await listClients(settings)).find((row) => row.client === client)).toMatchObject({
      blocked: true,
      session: { state: "blocked" },
    });
    const permissions = { methods: ["get_public_key"] as const, kinds: [] };
    const generation = generationOf(await listClients(settings), client);
    expect(
      await approveClient(settings, client, "unblock", permissions, shownAt(settings, generation)),
    ).toMatchObject({
      state: "known",
    });
    expect((await listClients(settings)).find((row) => row.client === client)).toMatchObject({
      blocked: false,
    });

    // 失効のあと、その端末は forbidden になり、起動時に「失効」と分かる。
    expect(await revoke(owner, second.key.publicKey)).toBe("revoked");
    expect((await boot(second.runtime)).kind).toBe("revoked");
    expect((await devices(owner.api)).devices.map((device) => device.state)).toContain("revoked");
  },
  60_000,
);

test.skipIf(!available)(
  "a failed B enrollment is retried from the same registration object",
  async () => {
    let rounds = 0;
    const retryable = rejectOnce("conflict", 409, () => {
      rounds += 1;
      return rounds === 2;
    });
    const rt = await browser(server, observePost("dkg_round1", retryable, server.forward));
    const registration = await Registration.start(rt, {
      kind: "dkg",
      name: "Retry",
      invite: server.invite(1),
    });
    await expect(registration.run()).rejects.toMatchObject({ code: "conflict" });
    expect(registration.step).toBe("signer");
    // 保存した操作 ID が残るので、再読み込み後も続けられる。
    expect(storage.has("rime.registration")).toBe(false);
    const { account } = await registration.run();
    expect((await devices(account.api)).devices[0]?.state).toBe("active");
    expect(storage.has("rime.registration")).toBe(false);
  },
  60_000,
);
