// t549: after a reload the page rebuilds its kit attempt from a note in `sessionStorage`. The note can be old, another
// account's or changed by hand: with a real server, giving up must then end nothing but the user's own open kit.
// oxlint-disable import/max-dependencies -- the notes are made by the real add and kit flows
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from "vite-plus/test";
import { devices, KitEnrollment } from "../account/index.ts";
import {
  available,
  fixtureRecipient,
  launchDeviceServer,
  type DeviceServer,
} from "../account/integration-support.ts";
import { ApiClient, ApiFailure } from "../api/index.ts";
import { listOps } from "../storage/index.ts";
import { emptyDb } from "../sync/recovery.integration-support.ts";
import { wasmForSync } from "../sync/signed-record-support.ts";
import type { Account } from "./account-flow.ts";
import { addDevice } from "./device-flow.ts";
import { registerOwner, stubStorage } from "./flow-support.ts";
import { readKitNote, saveKitNote, type KitNote } from "./kit-note.ts";
import { restoreKit } from "./kit-restore.ts";

// Preserve the API 1 fixtures when exercising product entry points.
vi.hoisted(() => {
  vi.stubEnv("VITE_RIME_JOB_PROTOCOL", "1");
});

let server: DeviceServer;
beforeAll(async () => {
  if (available) server = await launchDeviceServer(5);
}, 15_000);
afterAll(async () => {
  if (available) await server?.close();
});
beforeEach(() => {
  stubStorage();
  vi.stubGlobal("sessionStorage", localStorage);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

const refusals = [
  ["unavailable", 503],
  ["forbidden", 403],
] as const;

/** Offers a device. A kit's page is then lost, as by a reload: the lease ends, and the saved rows stay. */
async function offer(owner: Account, kind: "recovery_kit" | "browser") {
  const wasm = await wasmForSync();
  const db = emptyDb();
  const key = wasm.DeviceKey.generate();
  const api = new ApiClient(server.publicOrigin, 1, key, server.forward);
  const recipient = await fixtureRecipient(wasm, db, api, key, kind);
  const offered = await addDevice(owner, recipient.invite(), "New", kind);
  if (kind === "recovery_kit") await offered.finish();
  return {
    key: key.publicKey,
    recipient,
    note: (): KitNote => {
      const { pairs, enrollments } = offered;
      if (pairs === undefined || enrollments === undefined) throw new Error("not a kit");
      const { accountId: account, key: device } = owner;
      return { account, device: device.publicKey, key: key.publicKey, pairs, enrollments };
    },
    close: async () => {
      if (kind === "browser") await offered.finish();
      recipient.free();
      key.free();
      db.close();
    },
  };
}

/** The enrollments for which this device saved a request. */
async function enrollmentsSent(owner: Account): Promise<string[]> {
  const kinds = (await listOps(owner.rt.db)).map(({ kind }) => kind);
  return kinds.flatMap((kind) => /\/enrollments\/([0-9a-f]{64})\/messages$/u.exec(kind)?.[1] ?? []);
}

const stateOf = async (owner: Account, key: string) =>
  (await devices(owner.api)).devices.find((device) => device.device_key === key)?.state;

function restored(owner: Account, note: KitNote) {
  saveKitNote(note);
  return restoreKit(owner);
}

test.skipIf(!available)(
  "after a reload the open kit can be given up, and only the server's own answer says so",
  async () => {
    const owner = await registerOwner(server, 0);
    const kit = await offer(owner, "recovery_kit");
    const job = await restored(owner, kit.note());
    expect(job).toMatchObject({ account: owner.accountId, key: kit.key });
    expect(await stateOf(owner, kit.key)).toBe("enrolling");
    const closed = vi.fn<() => void>();
    for (const [code, status] of refusals) {
      const refuse = () => Promise.resolve(Response.json({ error: { code } }, { status }));
      const api = new ApiClient(server.publicOrigin, 1, owner.key, refuse);
      // oxlint-disable-next-line eslint/no-await-in-loop -- one refusal at a time
      const refused = await restoreKit({ ...owner, api });
      // oxlint-disable-next-line eslint/no-await-in-loop -- one refusal at a time
      await expect(refused?.giveUp?.(closed)).rejects.toMatchObject({ code });
    }
    expect(closed).not.toHaveBeenCalled();
    expect(await job?.giveUp?.(closed)).toBe("given-up");
    expect(closed).toHaveBeenCalledOnce();
    expect(await stateOf(owner, kit.key)).toBeUndefined();
    // The same ids again are only closed: that is not a cancel.
    expect(await job?.giveUp?.()).toBe("ended");
    expect(await stateOf(owner, owner.key.publicKey)).toBe("active");
    await kit.close();
  },
  30_000,
);

test.skipIf(!available)(
  "ids of an older attempt say nothing about the kit on show, which still waits",
  async () => {
    const owner = await registerOwner(server, 4);
    const old = await offer(owner, "recovery_kit");
    const { enrollments } = old.note();
    const kit = await offer(owner, "recovery_kit");
    const closed = vi.fn<() => void>();
    const job = await restored(owner, { ...kit.note(), enrollments });
    // First the server cancels the old attempt, then it answers that the ids are closed.
    await expect(job?.giveUp?.(closed)).rejects.toThrow("not about the kit on show");
    await expect(job?.giveUp?.(closed)).rejects.toThrow("not about the kit on show");
    expect(closed).not.toHaveBeenCalled();
    expect(await stateOf(owner, kit.key)).toBe("enrolling");
    await kit.close();
    await old.close();
  },
  30_000,
);

test.skipIf(!available)(
  "an old note of a kit that became active cancels nothing, and does not say that it was given up",
  async () => {
    const owner = await registerOwner(server, 1);
    const kit = await offer(owner, "recovery_kit");
    const enrollment = new KitEnrollment(kit.recipient);
    (await enrollment.activate((bytes) => Promise.resolve(new Uint8Array(bytes)))).fill(0);
    const job = await restored(owner, kit.note());
    const closed = vi.fn<() => void>();
    expect(await job?.giveUp?.(closed)).toBe("active");
    expect(closed).not.toHaveBeenCalled();
    expect(await stateOf(owner, kit.key)).toBe("active");
    enrollment.free();
    await kit.close();
  },
  30_000,
);

test.skipIf(!available)(
  "another account's note is dropped; with its account changed by hand it still reaches nothing",
  async () => {
    const owner = await registerOwner(server, 2);
    const other = await registerOwner(server, 3);
    const kit = await offer(other, "recovery_kit");
    const own = await offer(owner, "recovery_kit");
    expect(await restored(owner, kit.note())).toBeUndefined();
    expect(readKitNote()).toBeUndefined();

    const { account, device } = own.note();
    const forged = await restored(owner, { ...kit.note(), account, device });
    expect(forged?.giveUp).toBeUndefined();
    // The ids alone in a note of the own kit: refused here, and the server would refuse them too.
    const { enrollments } = kit.note();
    expect((await restored(owner, { ...own.note(), enrollments }))?.giveUp).toBeUndefined();
    const target = `/v1/enrollments/${enrollments.user}/messages`;
    await expect(owner.api.request("POST", target, { step: "cancel" })).rejects.toEqual(
      new ApiFailure("forbidden", 403),
    );
    expect(await stateOf(other, kit.key)).toBe("enrolling");
    expect(await stateOf(owner, own.key)).toBe("enrolling");

    // Another tab is adding a browser. With its ids in the note, this device could cancel it: the server would allow that.
    const known = await enrollmentsSent(owner);
    const phone = await offer(owner, "browser");
    const ids = (await enrollmentsSent(owner)).filter((id) => !known.includes(id));
    const [user = "", signer = ""] = ids;
    expect(ids).toHaveLength(2);
    const swapped = await restored(owner, { ...own.note(), enrollments: { user, signer } });
    expect(swapped).toMatchObject({ key: own.key });
    expect(swapped?.giveUp).toBeUndefined();
    expect(await stateOf(owner, phone.key)).toBe("enrolling");
    for (const opened of [kit, own, phone]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one device at a time
      await opened.close();
    }
  },
  45_000,
);
