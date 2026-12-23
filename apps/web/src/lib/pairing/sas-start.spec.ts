import { afterEach, expect, test, vi } from "vite-plus/test";
import type {
  AccountWasm,
  DeviceKey,
  PairingPin,
  SasAttempt,
  SasMessage,
} from "../account/wasm.ts";
import { registrationClient } from "../account/writer-client.ts";
import { ApiClient } from "../api/index.ts";
import { acquireRegistration, saveDeviceKey } from "../storage/index.ts";
import { STORES } from "../storage/schema.ts";
import { freshFactory, hex, rawGet, rawPut, tab } from "../storage/test-support.ts";
import { Deadline } from "./deadline.ts";
import type { SasView } from "./sas-driver.ts";
import { checkSasOrigin, startRecipientSas, type RecipientStart } from "./sas-start.ts";

afterEach(() => vi.restoreAllMocks());

test.each([
  "https://[2001:db8::1]",
  "https://example.com:0",
  "http://localhost",
  "https://example.com.",
  "https://example.12test",
])("rejects the unsupported pairing origin %s", (origin) => {
  expect(() => {
    checkSasOrigin(origin);
  }).toThrow("invalid_request");
});

test.each(["https://rime.example", "https://rime.example:8443", "https://192.0.2.1"])(
  "allows the shared SAS and HTTP origin %s",
  (origin) => {
    expect(() => {
      checkSasOrigin(origin);
    }).not.toThrow();
  },
);

test("the comparison deadline latches across monotonic elapsed time and never extends", () => {
  let wall = 100;
  let mono = 0;
  const deadline = new Deadline(600_000, { wall: () => wall, mono: () => mono });
  deadline.shorten(300_000);
  deadline.shorten(600_000);
  wall = 50;
  mono = 299_999;
  expect(deadline.remainingMs()).toBe(1);
  mono += 1;
  expect(deadline.expired()).toBe(true);
  wall = 0;
  mono = 0;
  expect(deadline.remainingMs()).toBe(0);
});

const origin = "https://rime.example";
const budget = `sas:${origin}:starts`;

/** D2's start over real storage, with the WASM handles replaced so their release can be seen. */
// oxlint-disable-next-line eslint/max-lines-per-function -- One fixture owns the lease, the replaced handles and their release.
async function recipient(serverOrigin = origin) {
  const db = tab(freshFactory());
  const controller = new AbortController();
  const signal = controller.signal;
  const lease = await acquireRegistration(db, { kind: "join", mode: "sas", origin, signal });
  await saveDeviceKey(lease.writer, hex(2), Uint8Array.of(1));
  const freed: string[] = [];
  const free = (name: string) => () => {
    freed.push(name);
  };
  const handles = (sid: string): [SasAttempt, SasMessage] => [
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Only the release is used here.
    { free: free("attempt") } as unknown as SasAttempt,
    { sid, kind: "commit2", value: new Uint8Array(32), free: free("commit2") },
  ];
  const startRecipient = vi.fn<RecipientStart["startRecipient"]>((_key, _origin, sid) =>
    handles(sid),
  );
  const afterRecord = vi.fn<() => Promise<PairingPin>>(() =>
    Promise.resolve({ free: free("pin") }),
  );
  const views: SasView[] = [];
  const api = new ApiClient(
    serverOrigin,
    2,
    { publicKey: hex(2), signRequest: () => "signed" },
    () => Promise.reject(new Error("nothing is sent before start()")),
  );
  return {
    controller,
    handles,
    startRecipient,
    afterRecord,
    freed,
    views,
    start: () =>
      startRecipientSas({
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The start needs one entry point.
        wasm: { SasAttempt: { startRecipient } } as unknown as AccountWasm,
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The replaced WASM ignores the key.
        key: { publicKey: hex(2) } as DeviceKey,
        api: registrationClient(api, lease.writer),
        lease,
        afterRecord,
        onView(view) {
          views.push(view);
        },
      }),
    db,
    async close() {
      await lease.end().catch(() => {});
      db.close();
    },
  };
}

test("D2 records the sid of its code before the secret, and only the screen gets the code", async () => {
  const f = await recipient();
  try {
    f.startRecipient.mockImplementationOnce((_key, given, sid) => {
      expect(given).toBe(origin);
      expect(f.afterRecord).toHaveBeenCalledTimes(1);
      throw new Error(sid);
    });
    await expect(f.start()).rejects.toThrow("invalid_request");
    const sid = String(f.startRecipient.mock.calls[0]?.[2]);
    expect(await rawGet(f.db, STORES.meta, `sas:${origin}:sid:${sid}`)).toMatchObject({ sid });
    expect(f.freed).toEqual(["pin"]);
  } finally {
    await f.close();
  }
});

test("a refused record makes no secret", async () => {
  const f = await recipient();
  try {
    const now = Date.now();
    await rawPut(f.db, STORES.meta, budget, [now, now, now]);
    await expect(f.start()).rejects.toMatchObject({ reason: "budget" });
    expect(f.afterRecord).not.toHaveBeenCalled();
    expect(f.startRecipient).not.toHaveBeenCalled();
  } finally {
    await f.close();
  }
});

test("a failed record makes no secret", async () => {
  const f = await recipient();
  try {
    vi.spyOn(IDBObjectStore.prototype, "add").mockImplementation(function (this: IDBObjectStore) {
      this.transaction.abort();
      return this.put(0, "after abort");
    });
    await expect(f.start()).rejects.toBeInstanceOf(Error);
    expect(f.afterRecord).not.toHaveBeenCalled();
    expect(f.startRecipient).not.toHaveBeenCalled();
    expect(await rawGet(f.db, STORES.meta, budget)).toBeUndefined();
  } finally {
    await f.close();
  }
});

test("an origin core would refuse stops the start before a slot is spent", async () => {
  const f = await recipient("http://localhost");
  try {
    await expect(f.start()).rejects.toMatchObject({ code: "invalid_request" });
    expect(f.startRecipient).not.toHaveBeenCalled();
    expect(await rawGet(f.db, STORES.meta, budget)).toBeUndefined();
  } finally {
    await f.close();
  }
});

test("losing the registration after the secret exists releases the handle, its message and the pin", async () => {
  const f = await recipient();
  try {
    f.startRecipient.mockImplementationOnce((_key, _origin, sid) => {
      f.controller.abort();
      return f.handles(sid);
    });
    await expect(f.start()).rejects.toBeInstanceOf(Error);
    expect(f.startRecipient).toHaveBeenCalledTimes(1);
    expect(f.freed.toSorted()).toEqual(["attempt", "commit2", "pin"]);
    expect(f.views).toEqual([]);
  } finally {
    await f.close();
  }
});

test("the code is not on the screen before the relay has the commitment, nor after the end", async () => {
  const f = await recipient();
  try {
    const driver = await f.start();
    // Before the relay has the commitment there is nothing to type yet.
    expect(f.views).toEqual([
      { phase: "publishing", code: undefined, emoji: undefined, reason: undefined },
    ]);
    driver.reject();
    expect(f.views.at(-1)).toMatchObject({ phase: "aborted", code: undefined });
    expect(f.freed.toSorted()).toEqual(["attempt", "commit2", "pin"]);
  } finally {
    await f.close();
  }
});
