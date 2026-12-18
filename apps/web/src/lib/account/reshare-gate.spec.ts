// t485 P2-1: each purpose passes the source's gate after its enrollment ticket and before anything is sealed or sent.
// When the gate refuses (the log crossed a repair after the anchor was chosen), neither purpose seals or contributes.
import { beforeEach, expect, test, vi } from "vite-plus/test";
import type * as Api from "../api/index.ts";
import type { ApiClient } from "../api/index.ts";
import type { DeviceList, KeyPurpose } from "@rime/api-types";
import { RepairMovedDuringAdd, sealGate } from "./offer-anchor.ts";
import {
  offerReshareOn,
  reshareOperation,
  type ReshareChannel,
  type ReshareSource,
} from "./reshare.ts";
import type { AccountWasm, DeviceShare } from "./wasm.ts";

const mocks = vi.hoisted(() => ({
  events: [] as string[],
  failStart: undefined as string | undefined,
}));

vi.mock("../api/index.ts", async (original) => ({
  ...(await original<typeof Api>()),
  DurableRequests: class {
    postPrivate(_id: string, path: string) {
      mocks.events.push(`send ${path}`);
      return Promise.resolve({ step: "accepted", pair_id: path });
    }
  },
}));
vi.mock("./protocol.ts", async (original) => ({
  ...(await original<object>()),
  start: (_requests: unknown, _id: string, spec: { purpose: KeyPurpose }) => {
    mocks.events.push(`ticket ${spec.purpose}`);
    if (mocks.failStart === spec.purpose) return Promise.reject(new Error("start failed"));
    return Promise.resolve({
      enrollment_id: spec.purpose,
      account_id: "account",
      purpose: spec.purpose,
      expires_at: 1,
      start: {
        kind: "reshare",
        group_key: "group",
        server_commitment: "AQ",
        known_device_shares: [],
      },
    });
  },
}));
vi.mock("./responses.ts", () => ({ expectStep: (value: unknown) => value }));
vi.mock("./devices.ts", () => ({
  devices: () => Promise.resolve({}),
  knownSharesForReshare: () => Promise.resolve([]),
}));
vi.mock("../storage/index.ts", () => ({
  loadEnrollment: () => Promise.resolve(),
  limitRegistration: () => {},
  saveEnrollmentContribution: (_db: unknown, id: string) =>
    Promise.resolve({
      forServer: Uint8Array.of(1),
      envelope: new TextEncoder().encode(
        JSON.stringify({ v: 1, ciphertext: id, sender_key: "donor" }),
      ),
    }),
}));

const fakeWasm = {
  knownSharesDigest: () => "digest",
  reshareContext: () => Uint8Array.of(2),
  reshareStart: () => ({ forNewDevice: Uint8Array.of(3), forServer: Uint8Array.of(4), free() {} }),
};
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the offer uses only these calls once its helpers are mocked
const wasm = fakeWasm as unknown as AccountWasm;
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the offer reads only these fields once its helpers are mocked
const api = {
  signer: { publicKey: "donor" },
  millisecondsUntil: () => 1000,
} as unknown as ApiClient;
const channel: ReshareChannel = {
  recipientKey: "recipient",
  seal() {
    mocks.events.push("seal");
    return { v: 1, ciphertext: "sealed", sender_key: "donor" };
  },
};

function source(check: () => Promise<void>, parties = 2): ReshareSource {
  return {
    accountId: "account",
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the offer compares only the public key
    key: { publicKey: "donor" } as unknown as ReshareSource["key"],
    anchor: Uint8Array.of(3),
    gate: sealGate(parties, check),
    share(purpose: KeyPurpose, _list: DeviceList) {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the offer reads only these fields of the share
      return Promise.resolve({
        pairId: `${purpose}-pair`,
        publicKey: "group",
        free() {},
      } as unknown as DeviceShare);
    },
  };
}

// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the storage helpers that take it are mocked
const db = {} as unknown as Parameters<typeof offerReshareOn>[1];

function offer(from: ReshareSource, purpose: KeyPurpose) {
  return offerReshareOn(
    wasm,
    db,
    api,
    from,
    channel,
    "New device",
    "browser",
    purpose,
    reshareOperation(),
  );
}

beforeEach(() => {
  mocks.events.length = 0;
  mocks.failStart = undefined;
});

test("both purposes seal only after both tickets and the one check", async () => {
  const from = source(() => {
    mocks.events.push("check");
    return Promise.resolve();
  });
  await Promise.all([offer(from, "user"), offer(from, "signer")]);
  const check = mocks.events.indexOf("check");
  expect(mocks.events.filter((event) => event === "check")).toHaveLength(1);
  expect(mocks.events.indexOf("ticket user")).toBeLessThan(check);
  expect(mocks.events.indexOf("ticket signer")).toBeLessThan(check);
  expect(mocks.events.indexOf("seal")).toBeGreaterThan(check);
  expect(mocks.events.filter((event) => event === "seal")).toHaveLength(2);
  expect(mocks.events.filter((event) => event.startsWith("send"))).toHaveLength(2);
});

test("a repair crossed after the anchor was chosen stops both purposes before sealing or sending", async () => {
  const from = source(() => Promise.reject(new RepairMovedDuringAdd()));
  const user = offer(from, "user");
  const signer = offer(from, "signer");
  await expect(user).rejects.toThrow(RepairMovedDuringAdd);
  await expect(signer).rejects.toThrow(RepairMovedDuringAdd);
  expect(mocks.events.toSorted()).toEqual(["ticket signer", "ticket user"]);
});

test("a purpose that fails before its ticket stops the other at the gate, without a check", async () => {
  mocks.failStart = "signer";
  let checks = 0;
  const from = source(() => {
    checks += 1;
    return Promise.resolve();
  });
  const results = await Promise.allSettled([offer(from, "user"), offer(from, "signer")]);
  expect(results.map((result) => result.status)).toEqual(["rejected", "rejected"]);
  expect(checks).toBe(0);
  expect(mocks.events).not.toContain("seal");
  expect(mocks.events.some((event) => event.startsWith("send"))).toBe(false);
});

test("the retained-user retry passes the gate with its one purpose", async () => {
  const from = source(() => Promise.reject(new RepairMovedDuringAdd()), 1);
  await expect(offer(from, "signer")).rejects.toThrow(RepairMovedDuringAdd);
  expect(mocks.events).toEqual(["ticket signer"]);
});
