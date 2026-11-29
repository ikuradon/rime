// oxlint-disable import/max-dependencies, eslint/max-lines, eslint/max-lines-per-function, vitest/no-conditional-in-test -- Real relay and browser entry points share the fixtures and intercept specific messages.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from "vite-plus/test";
import {
  available,
  launchDeviceServer,
  observePost,
  requestUrl,
} from "../account/integration-support.ts";
import { devices } from "../account/index.ts";
import type { SasView } from "../pairing/sas-driver.ts";
import {
  currentDevicePublicKey,
  loadPairingIdentity,
  readShare,
  RegistrationBusy,
} from "../storage/index.ts";
import { freshFactory, tab } from "../storage/test-support.ts";
import type { Account } from "./account-flow.ts";
import { addDevice, pollJoining, startJoining } from "./device-flow.ts";
import { browser, registerOwner, required, stubStorage } from "./flow-support.ts";
import { Registration } from "./registration-flow.ts";
import type { Runtime } from "./runtime.ts";
import { joinSas, offerSas, type SasControls, type SasUi } from "./sas-flow.ts";
import { sleep } from "./time.ts";

let server: Awaited<ReturnType<typeof launchDeviceServer>>;
beforeAll(async () => {
  if (available) server = await launchDeviceServer(6);
}, 15_000);
afterAll(async () => {
  if (available) await server?.close();
});
beforeEach(stubStorage);
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function comparison() {
  const ready = Promise.withResolvers<SasView>();
  const code = Promise.withResolvers<string>();
  let controls: SasControls | undefined;
  const ui: SasUi = {
    onControls(value) {
      controls = value;
    },
    onView(view) {
      if (view.phase === "waiting") code.resolve(view.sid);
      if (view.phase === "comparing") ready.resolve(view);
    },
    sleep: (_ms, signal) => sleep(100, signal),
  };
  return {
    ui,
    code: code.promise,
    ready: ready.promise,
    confirm: () => required(controls, "comparison controls").confirm(),
    reject() {
      required(controls, "comparison controls").reject();
    },
  };
}

function startReceiver(rt: Runtime, control: AbortController) {
  const second = comparison();
  const join = joinSas(rt, second.ui, undefined, control.signal);
  void join.catch(() => {});
  return { second, join };
}

function startDonor(owner: Account, code: string, control: AbortController) {
  const first = comparison();
  const offer = offerSas(owner, code, "SAS receiver", first.ui, control.signal);
  void offer.catch(() => {});
  return { first, offer };
}

test.skipIf(!available)(
  "both real SAS confirmations activate A/B once despite a lost MAC response",
  async () => {
    let starts = 0;
    let contributions = 0;
    let macs = 0;
    let firstMac: BodyInit | null | undefined;
    let repeated = false;
    const donorTransport: typeof fetch = observePost(
      "reshare_contribution",
      ({ send }) => {
        contributions += 1;
        return send();
      },
      async (input, options) => {
        const url = requestUrl(input);
        if (
          options?.method === "POST" &&
          url.endsWith("/v1/enrollments") &&
          options.body instanceof Uint8Array &&
          new TextDecoder().decode(options.body).includes('"reshare"')
        )
          starts += 1;
        if (
          options?.method === "POST" &&
          url.includes("/v1/pairings/") &&
          options.body instanceof Uint8Array &&
          new TextDecoder().decode(options.body).includes('"confirm1"')
        ) {
          macs += 1;
          if (macs === 1) {
            firstMac = options.body.slice();
            await server.forward(input, options);
            throw new Error("lost confirmation response");
          }
          if (firstMac instanceof Uint8Array) {
            const copy = options.body;
            repeated =
              firstMac.length === copy.length && firstMac.every((byte, i) => byte === copy[i]);
          }
        }
        return server.forward(input, options);
      },
    );
    const rt = await browser(server);
    const donorRt = await browser(server, donorTransport);
    const owner = await registerOwner(server, 0, donorRt);
    const control = new AbortController();
    const { second, join } = startReceiver(rt, control);
    try {
      const { first, offer } = startDonor(owner, await second.code, control);
      const [left, right] = await Promise.all([first.ready, second.ready]);
      expect(left.emoji).toHaveLength(7);
      expect(left.emoji).toEqual(right.emoji);
      await first.confirm();
      expect(starts).toBe(0);
      await second.confirm();
      const [job, joining] = await Promise.all([offer, join]);
      const attempt = required(joining, "verified recipient").attempt;
      try {
        await vi.waitFor(() => {
          expect({ starts, contributions, repeated }).toEqual({
            starts: 2,
            contributions: 2,
            repeated: true,
          });
        });
        // The original comparison has expired when the first envelope is opened.
        const monotonic = performance.now.bind(performance);
        vi.spyOn(performance, "now").mockImplementation(() => monotonic() + 601_000);
        const joined = required(await pollJoining(rt, attempt), "active recipient");
        expect(joined.account.accountId === owner.accountId).toBe(true);
        expect(await job.completed()).toBe(true);
        joined.account.key.free();
      } finally {
        attempt.free();
        await job.finish();
      }
    } finally {
      control.abort();
      owner.key.free();
      donorRt.db.close();
      rt.db.close();
    }
  },
  20_000,
);

test.skipIf(!available).each([
  ["different", 1],
  ["destroyed", 2],
  ["expired", 3],
] as const)(
  "%s leaves the real account with only its original browser",
  async (mode, invite) => {
    const owner = await registerOwner(server, invite);
    const control = new AbortController();
    const rt = await browser(server);
    const { second, join } = startReceiver(rt, control);
    try {
      const code = await second.code;
      if (mode === "expired") server.expirePairing(code);
      const { first, offer } = startDonor(owner, code, control);
      if (mode !== "expired") {
        await Promise.all([first.ready, second.ready]);
        await first.confirm();
        if (mode === "different") second.reject();
        else control.abort();
      }
      await expect(join).rejects.toBeInstanceOf(Error);
      control.abort();
      await expect(offer).rejects.toBeInstanceOf(Error);
      expect((await devices(owner.api)).devices).toHaveLength(1);
    } finally {
      control.abort();
      owner.key.free();
      owner.rt.db.close();
      rt.db.close();
    }
  },
  20_000,
);

async function verified(owner: Account, rt: Runtime, control: AbortController) {
  const { second, join } = startReceiver(rt, control);
  const code = await Promise.race([
    second.code,
    join.then(() => {
      throw new Error("receiver ended before publication");
    }),
  ]);
  const { first, offer } = startDonor(owner, code, control);
  await Promise.all([first.ready, second.ready]);
  await Promise.all([first.confirm(), second.confirm()]);
  const [job, joining] = await Promise.all([offer, join]);
  return { job, attempt: required(joining, "verified receiver").attempt };
}

test.skipIf(!available)(
  "SAS retains A after a lost save response and starts and contributes only B on retry",
  async () => {
    let lost = true;
    let unclear = false;
    let retesting = false;
    let contributions = 0;
    const starts: string[] = [];
    const transport = observePost(
      "storage_check",
      async ({ send }) => {
        const response = await send();
        if (lost) throw new Error("lost response after save");
        return response;
      },
      observePost(
        "storage_challenge",
        ({ send }) => {
          if (unclear) return Promise.reject(new Error("status unknown"));
          return send();
        },
        server.forward,
      ),
    );
    const donorTransport = observePost(
      "reshare_contribution",
      ({ send }) => {
        if (retesting) contributions += 1;
        return send();
      },
      (input, options) => {
        if (
          retesting &&
          options?.method === "POST" &&
          requestUrl(input).endsWith("/v1/enrollments") &&
          options.body instanceof Uint8Array
        ) {
          const body = new TextDecoder().decode(options.body);
          starts.push(body.includes('"purpose":"signer"') ? "signer" : "unexpected");
        }
        return server.forward(input, options);
      },
    );
    const rt = await browser(server, transport);
    const owner = await registerOwner(server, 4, await browser(server, donorTransport));
    const control = new AbortController();
    try {
      const first = await verified(owner, rt, control);
      const candidate = await first.attempt.prepare();
      const key = first.attempt.key.publicKey;
      try {
        await expect(first.attempt.confirmBrowser("user")).rejects.toMatchObject({
          code: "network",
        });
        lost = false;
      } finally {
        await first.attempt.releaseLease();
        first.attempt.free();
        first.attempt.key.free();
        await first.job.finish();
      }

      unclear = true;
      await expect(joinSas(rt, comparison().ui, undefined, control.signal)).rejects.toMatchObject({
        code: "network",
      });
      unclear = false;
      const stored = await loadPairingIdentity(rt.db, rt.origin, key);
      expect(stored?.user.pairId === candidate.user.pairId).toBe(true);
      const share = await readShare(rt.db, candidate.user.pairId);
      expect(share !== null).toBe(true);
      share?.fill(0);

      await expect(joinSas(rt, comparison().ui, undefined, control.signal)).rejects.toMatchObject({
        reason: "mailboxes",
      });
      const now = Date.now.bind(Date);
      vi.spyOn(Date, "now").mockImplementation(() => now() + 720_000);
      retesting = true;
      const retry = await verified(owner, rt, control);
      try {
        expect(retry.job.retryingSigner).toBe(true);
        expect(retry.attempt.retainedUserPair() === candidate.user.pairId).toBe(true);
        const joined = required(await pollJoining(rt, retry.attempt), "recipient with retained A");
        expect(joined.account.identity.user.pairId === candidate.user.pairId).toBe(true);
        expect(await retry.job.completed()).toBe(true);
        expect(starts).toEqual(["signer"]);
        expect(contributions).toBe(1);
        joined.account.key.free();
      } finally {
        retry.attempt.free();
        await retry.job.finish();
      }
    } finally {
      control.abort();
      owner.key.free();
      owner.rt.db.close();
      rt.db.close();
    }
  },
  20_000,
);

test.skipIf(!available)(
  "a SAS recipient excludes another tab and account creation before communication",
  async () => {
    const rt = await browser(server);
    rt.db.close();
    const factory = freshFactory();
    const first = tab(factory);
    const later = tab(factory);
    const control = new AbortController();
    const { second, join } = startReceiver({ ...rt, db: first }, control);
    const transport = vi.fn<typeof fetch>(server.forward);
    const competing = { ...rt, db: later, transport };
    try {
      await second.code;
      const current = await currentDevicePublicKey(first);
      expect(current !== null).toBe(true);
      await expect(joinSas(competing, comparison().ui)).rejects.toBeInstanceOf(RegistrationBusy);
      await expect(
        Registration.start(competing, { kind: "dkg", name: "Competing tab" }),
      ).rejects.toBeInstanceOf(RegistrationBusy);
      expect(transport).not.toHaveBeenCalled();
      expect((await currentDevicePublicKey(later)) === current).toBe(true);
      control.abort();
      await expect(join).rejects.toBeInstanceOf(Error);
    } finally {
      control.abort();
      first.close();
      later.close();
    }
  },
  15_000,
);

test.skipIf(!available)(
  "an unresolved SAS start blocks a QR start for the same recipient",
  async () => {
    const owner = await registerOwner(server, 5);
    const rt = await browser(server);
    const receiver = new AbortController();
    const donor = new AbortController();
    const arrived = Promise.withResolvers<void>();
    const delayed = Promise.withResolvers<void>();
    let starts = 0;
    const transport: typeof fetch = async (input, options) => {
      if (options?.method !== "POST" || !requestUrl(input).endsWith("/v1/enrollments"))
        return server.forward(input, options);
      starts += 1;
      if (starts === 2) arrived.resolve();
      await delayed.promise;
      throw new Error("start never reached the server");
    };
    const source = {
      ...owner,
      api: server.signed(owner.key, transport),
      rt: { ...owner.rt, transport },
    };
    const { second, join } = startReceiver(rt, receiver);
    try {
      const { first, offer } = startDonor(source, await second.code, donor);
      await Promise.all([first.ready, second.ready]);
      await Promise.all([first.confirm(), second.confirm()]);
      const sas = required(await join, "SAS receiver");
      await arrived.promise;
      donor.abort();
      await expect(offer).rejects.toMatchObject({ name: "AbortError" });
      delayed.resolve();
      await sas.attempt.releaseLease();
      sas.attempt.free();
      const qr = required(await startJoining(rt, sas.attempt.key), "second mode");
      try {
        await expect(
          addDevice(source, qr.invite, "Same receiver", "browser"),
        ).rejects.toMatchObject({ reason: "pending" });
        expect(starts).toBe(2);
        expect((await devices(owner.api)).devices).toHaveLength(1);
      } finally {
        await qr.attempt.releaseLease();
        qr.attempt.free();
        qr.attempt.key.free();
      }
    } finally {
      delayed.resolve();
      donor.abort();
      receiver.abort();
      owner.key.free();
      owner.rt.db.close();
      rt.db.close();
    }
  },
  20_000,
);
