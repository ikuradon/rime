import { afterAll, beforeAll, expect, test, vi } from "vite-plus/test";
import { KitEnrollment, devices } from "../account/index.ts";
import {
  available,
  fixtureRecipient,
  launchDeviceServer,
  requestUrl,
  type DeviceServer,
} from "../account/integration-support.ts";
import { activateReplacementKit } from "../account/recovery-kit.ts";
import { ApiFailure } from "../api/index.ts";
import { dispose, owner, rotate, rotationVersion } from "./integration-support.ts";
import { retryMembershipConflict } from "./membership-retry.ts";
import { createKit, device, emptyDb, recover, wasmOf } from "./recovery.integration-support.ts";

// Preserve the API 1 fixtures when exercising product entry points.
vi.hoisted(() => {
  vi.stubEnv("VITE_RIME_JOB_PROTOCOL", "1");
});

let server: DeviceServer;
beforeAll(async () => {
  if (available) server = await launchDeviceServer(2);
}, 15_000);
afterAll(async () => {
  if (available) await server?.close();
});

interface Run {
  /** Settles when the replacement kit is activated, published and verified, or rejects. */
  activated: Promise<void>;
  attempts(): number;
  state(): Promise<string | undefined>;
}

/** A fetcher that, once armed, lets `original` rotate the log just before the next membership probe is sent. */
function racingFetch(original: Awaited<ReturnType<typeof owner>>) {
  let armed = false;
  const fetcher: typeof fetch = async (input, init) => {
    if (
      armed &&
      init?.method === "POST" &&
      new URL(requestUrl(input)).pathname === "/v1/sync/records"
    ) {
      armed = false;
      await rotate(original.log, await rotationVersion(original.log, original.key.publicKey));
    }
    return server.forward(input, init);
  };
  return {
    fetcher,
    arm: () => {
      armed = true;
    },
  };
}

/**
 * A recovered browser M makes a replacement kit while another member O rotates the permission log.
 * Activating the new kit changes the roster, so O's rotation lands between the activation and M's publication:
 * it is sent just before M's probe, which then finds the log already moved.
 */
async function replaceWhileAnotherMemberRotates(
  index: number,
  retried: boolean,
  check: (run: Run) => Promise<void>,
) {
  const original = await owner(server, index);
  const first = await createKit(server, original);
  const race = racingFetch(original);
  const recovered = await recover(server, first.file, race.fetcher);
  const wasm = await wasmOf();
  const key = wasm.DeviceKey.generate();
  const db = emptyDb();
  const recipient = await fixtureRecipient(wasm, db, server.signed(key), key, "recovery_kit");
  const enrollment = new KitEnrollment(recipient);
  let attempts = 0;
  try {
    expect(recovered.completed).toBe(true);
    const publish = await recovered.browser.offerReplacement(recipient.invite(), key.publicKey);
    const publishing = () => {
      attempts += 1;
      return publish();
    };
    const api = server.signed(original.key);
    await check({
      activated: activateReplacementKit(
        wasm,
        db,
        server.publicOrigin,
        enrollment,
        async (bytes) => new Uint8Array(await server.saveKit("replacement", bytes)),
        async () => {
          race.arm();
          await (retried ? retryMembershipConflict(publishing) : publishing());
        },
        server.forward,
      ),
      attempts: () => attempts,
      state: async () => device(await devices(api), key.publicKey)?.state,
    });
  } finally {
    enrollment.free();
    recipient.free();
    key.free();
    db.close();
    recovered.browser.free();
    recovered.web.close();
    first.file.fill(0);
    dispose(original);
  }
}

test.skipIf(!available)(
  "without a retry, another member's rotation between activation and publication loses the race",
  () =>
    replaceWhileAnotherMemberRotates(0, false, async (run) => {
      await expect(run.activated).rejects.toBeInstanceOf(ApiFailure);
      await expect(run.activated).rejects.toMatchObject({ code: "conflict" });
      expect(run.attempts()).toBe(1);
      // The server still activated the new kit: only the publication lost.
      expect(await run.state()).toBe("active");
    }),
  30_000,
);

test.skipIf(!available)(
  "with the retry, the replacement publishes after another member's rotation and the saved kit verifies",
  () =>
    replaceWhileAnotherMemberRotates(1, true, async (run) => {
      await run.activated;
      expect(run.attempts()).toBe(2);
      expect(await run.state()).toBe("active");
    }),
  30_000,
);
