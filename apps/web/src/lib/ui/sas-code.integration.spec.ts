/* oxlint-disable eslint/max-lines-per-function, import/max-dependencies -- The test walks both devices through their real account, relay and enrollment flows. */
// oxlint-disable vitest/no-conditional-in-test -- The modes share one enrollment flow with different input fixtures.
import { afterEach, expect, test, vi } from "vite-plus/test";
import { available, launchDeviceServer } from "../account/integration-support.ts";
import type { AccountWasm, DeviceKey, SasAttempt, SasMessage } from "../account/wasm.ts";
import { deriveSasSid, normalizeSasCode } from "../pairing/sas-code.ts";
import { browser, registerOwner, required, stubStorage } from "./flow-support.ts";
import { offerSas, type SasControls } from "./sas-flow.ts";
import {
  activated,
  counts,
  observed,
  receiver,
  records,
} from "./sas-integration/integration-support.ts";
import { sleep } from "./time.ts";

type RecipientFixture = AccountWasm["SasAttempt"] & {
  startRecipient(key: DeviceKey, origin: string, sid: string): [SasAttempt, SasMessage];
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test.skipIf(!available).each(["numeric", "legacy"] as const)(
  "SAS-C %s entry reaches real WASM comparison and saves both pairs",
  async (mode) => {
    stubStorage();
    const relay = await launchDeviceServer(2);
    const network = observed(relay);
    const owner = await registerOwner(relay, 0, await browser(relay, network.transport));
    const rt = await browser(relay);
    const controller = new AbortController();
    const testCode = "01234567";
    const matchingSid = required(deriveSasSid(testCode), "derived sid");
    await expect(
      offerSas(owner, matchingSid, "C2", { onView: () => {}, onControls: () => {} }),
    ).rejects.toMatchObject({ reason: "missing", slotReturned: true });
    expect(await records(owner.rt)).toBe(0);
    if (mode === "numeric") {
      // Use the existing WASM entry point with a test SID. The shipped D2 still generates hex.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The generated module exposes this existing WASM method to the test.
      const wasm = rt.wasm.SasAttempt as RecipientFixture;
      vi.spyOn(wasm, "startRecipientRecorded").mockImplementation(async (key, origin, record) => {
        await record(matchingSid);
        return wasm.startRecipient(key, origin, matchingSid);
      });
    }
    const d2 = receiver(rt);
    try {
      const published = await d2.code;
      const input = normalizeSasCode(
        mode === "numeric" ? "０１２３−４５６７" : published.toUpperCase(),
      );
      const sid =
        input.kind === "code"
          ? deriveSasSid(input.digits)
          : input.kind === "legacy"
            ? input.sid
            : null;
      expect(sid).toBe(published);
      const comparing = Promise.withResolvers<void>();
      const controls = Promise.withResolvers<SasControls>();
      network.sent.length = 0;
      const offer = offerSas(
        owner,
        required(sid, "input sid"),
        "C2",
        {
          onView(view) {
            if (view.phase === "comparing") comparing.resolve();
          },
          onControls(value) {
            controls.resolve(value);
          },
          sleep: (_ms, signal) => sleep(100, signal),
        },
        controller.signal,
      );
      void offer.catch(() => {});
      await Promise.all([comparing.promise, d2.ready]);
      await (await controls.promise).confirm();
      expect(counts(network.sent)).toMatchObject({ starts: 0, contributions: 0 });
      await d2.confirm();
      const [job, joined] = await Promise.all([offer, d2.join]);
      try {
        const recipient = await activated(rt, required(joined, "verified receiver").attempt);
        expect(job.pairs).toEqual({
          user: recipient.account.identity.user.pairId,
          signer: recipient.account.identity.signer.pairId,
        });
        expect(await job.completed()).toBe(true);
        expect(await records(owner.rt)).toBe(1);
        recipient.account.key.free();
      } finally {
        await job.finish();
      }
    } finally {
      controller.abort();
      await d2.close();
      owner.key.free();
      owner.rt.db.close();
      rt.db.close();
      await relay.close();
    }
  },
  40_000,
);
