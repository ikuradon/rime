// oxlint-disable vitest/no-conditional-in-test -- The transports model an outage and a deadline crossing.
import { afterAll, beforeAll, expect, test, vi } from "vite-plus/test";
import { available, launchDeviceServer, requestUrl } from "../account/integration-support.ts";
import { RecoveryBrowser } from "../account/recovery.ts";
import { wasmForSync } from "../sync/signed-record-support.ts";
import { addDevice, pollJoining, startJoining } from "./device-flow.ts";
import { browser, registerOwner, required, stubStorage } from "./flow-support.ts";
import { Registration } from "./registration-flow.ts";
import type { Runtime } from "./runtime.ts";

// Preserve the API 1 fixtures when exercising product entry points.
vi.hoisted(() => {
  vi.stubEnv("VITE_RIME_JOB_PROTOCOL", "1");
});

let server: Awaited<ReturnType<typeof launchDeviceServer>>;
beforeAll(async () => {
  if (available) server = await launchDeviceServer(3);
}, 15_000);
afterAll(async () => {
  if (available) await server?.close();
});

test.skipIf(!available)(
  "the same Registration can retry after its connection revokes the lease",
  async () => {
    stubStorage();
    let offline = true;
    const rt = await browser(server, (input, options) =>
      offline ? Promise.reject(new Error("offline")) : server.forward(input, options),
    );
    const registration = await Registration.start(rt, {
      kind: "dkg",
      name: "Retry",
      invite: server.invite(0),
    });
    try {
      await expect(registration.run()).rejects.toMatchObject({ code: "network" });
      rt.db.close();
      offline = false;
      const { account } = await registration.run();
      expect(account.accountId).toMatch(/^[a-f0-9]{64}$/u);
      account.key.free();
    } finally {
      await registration.free();
      rt.db.close();
    }
  },
  25_000,
);

async function receiver(kind: "join" | "recover", rt: Runtime) {
  if (kind === "recover") {
    const recovered = await RecoveryBrowser.open(
      await wasmForSync(),
      rt.db,
      rt.origin,
      true,
      rt.transport,
    );
    return {
      invite: required(recovered.recipient().invite, "recovery invite"),
      activate: () => recovered.activate(),
      async close() {
        await recovered.release();
        recovered.free();
      },
    };
  }
  const joining = required(await startJoining(rt), "join invite");
  return {
    invite: joining.invite,
    activate: () => pollJoining(rt, joining.attempt),
    async close() {
      await joining.attempt.releaseLease();
      joining.attempt.free();
      joining.attempt.key.free();
    },
  };
}

test.skipIf(!available).each([
  ["join", 1],
  ["recover", 2],
] as const)(
  "%s can confirm opened bundles after the QR and initial Writer deadlines",
  async (kind, invite) => {
    stubStorage();
    const owner = await registerOwner(server, invite);
    const monotonic = vi.spyOn(performance, "now").mockReturnValue(100);
    const crossed = vi.fn<() => void>(() => {
      monotonic.mockReturnValue(901_000);
    });
    const rt = await browser(server, (request, options) => {
      if (options?.method === "POST" && requestUrl(request).endsWith("/messages")) crossed();
      return server.forward(request, options);
    });
    const recipient = await receiver(kind, rt);
    try {
      // The server clock continues normally; only the browser's monotonic clock advances.
      monotonic.mockReturnValue(599_000);
      const offered = await addDevice(owner, recipient.invite, "Boundary", "browser");
      try {
        expect(await recipient.activate()).not.toBeNull();
        expect(crossed).toHaveBeenCalled();
      } finally {
        await offered.finish();
      }
    } finally {
      monotonic.mockRestore();
      await recipient.close();
      rt.db.close();
      owner.key.free();
      owner.rt.db.close();
    }
  },
  30_000,
);
