/* oxlint-disable eslint/max-lines-per-function, import/max-dependencies, vitest/no-conditional-in-test -- The test walks both devices through their real account, relay and enrollment flows. */
import { readFileSync } from "node:fs";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { available, launchDeviceServer } from "../account/integration-support.ts";
import { checkSasOrigin, type RecipientStart } from "../pairing/sas-start.ts";
import { rawGet } from "../storage/test-support.ts";
import { browser, registerOwner, required, stubStorage } from "./flow-support.ts";
import { offerSas, type SasControls } from "./sas-flow.ts";
import {
  activated,
  counts,
  observed,
  receiver,
  records,
  shownSid,
} from "./sas-integration/integration-support.ts";
import type { AppWasm } from "./runtime.ts";
import { sleep } from "./time.ts";
import { initSyncWasm } from "../sync/signed-record-support.ts";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test.skipIf(!available)(
  "the eight digits D2 shows reach real WASM comparison and save both pairs",
  async () => {
    stubStorage();
    const relay = await launchDeviceServer(2);
    const network = observed(relay);
    const owner = await registerOwner(relay, 0, await browser(relay, network.transport));
    const rt = await browser(relay);
    const controller = new AbortController();
    await expect(
      offerSas(owner, shownSid("01234567"), "C2", { onView: () => {}, onControls: () => {} }),
    ).rejects.toMatchObject({ reason: "missing", slotReturned: true });
    expect(await records(owner.rt)).toBe(0);
    const d2 = receiver(rt);
    try {
      const shown = await d2.digits;
      expect(shown).toMatch(/^[0-9]{8}$/u);
      const sid = shownSid(`${shown.slice(0, 4)}−${shown.slice(4)}`);
      // D2's own records hold the sid only.
      expect(await records(rt)).toBe(1);
      expect(await rawGet(rt.db, "meta", `sas:${rt.origin}:sid:${sid}`)).toMatchObject({
        role: "d2",
        sid,
      });
      const comparing = Promise.withResolvers<void>();
      const controls = Promise.withResolvers<SasControls>();
      network.sent.length = 0;
      const offer = offerSas(
        owner,
        sid,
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

/** Origins at the edges of both checks: core's own fixtures, and the ones the Web check names. */
function originsToCompare(): string[] {
  const path = new URL(
    "../../../../../crates/rime-core/tests/fixtures/sas-v1.json",
    import.meta.url,
  );
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- core's checked-in fixture
  const fixture = JSON.parse(readFileSync(path, "utf8")) as Record<
    "browserOrigins" | "rejectedOrigins",
    string[]
  >;
  return [
    ...fixture.browserOrigins,
    ...fixture.rejectedOrigins,
    "https://rime.example",
    "https://rime.example:8443",
    "https://192.0.2.1",
    "https://255.255.255.255:1",
    "https://1a.example",
    "https://a--b.example",
    `https://${"a".repeat(63)}.${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(61)}`,
  ];
}

function acceptedByWeb(origin: string): boolean {
  try {
    checkSasOrigin(origin);
    return true;
  } catch {
    return false;
  }
}

// Core checks the origin only after D2 has recorded a start, so a stricter core would waste the start.
test.skipIf(!available)("core accepts every origin that the Web check accepts", async () => {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- one wasm module, several views
  const wasm = (await initSyncWasm()) as unknown as AppWasm;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- wasm-pack generated export
  const sas = wasm.SasAttempt as RecipientStart;
  const key = wasm.DeviceKey.generate();
  const accepted = originsToCompare().filter((origin) => acceptedByWeb(origin));
  expect(accepted.length).toBeGreaterThan(8);
  try {
    for (const origin of accepted) {
      const [attempt, commit2] = sas.startRecipient(key, origin, shownSid("01234567"));
      attempt.free();
      commit2.free();
    }
  } finally {
    key.free();
  }
});
