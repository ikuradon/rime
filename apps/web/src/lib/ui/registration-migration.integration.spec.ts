// oxlint-disable vitest/no-conditional-in-test -- Parameterized cases model both outcomes of a lost response.
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { available, launchDeviceServer, requestUrl } from "../account/integration-support.ts";
import { jsonBytes, opId } from "../api/index.ts";
import { loadRegistrationProgress, STORES } from "../storage/index.ts";
import {
  freshFactory,
  hex,
  rawPut,
  seedDevice,
  snapshotStorage,
  tab,
} from "../storage/test-support.ts";
import { boot } from "./account-flow.ts";
import { RegistrationUnverified } from "./registration-unverified.ts";
import { browser, required, storage, stubStorage } from "./flow-support.ts";
import { Registration } from "./registration-flow.ts";
import { RegistrationInviteNeeded } from "./registration-invite-needed.ts";

let server: Awaited<ReturnType<typeof launchDeviceServer>>;
beforeAll(async () => {
  if (available) server = await launchDeviceServer(5);
}, 15_000);
afterAll(async () => {
  if (available) await server?.close();
});

// oxlint-disable-next-line eslint/max-lines-per-function -- A v4 fixture seeds related rows before opening v5.
async function legacy(
  index: number,
  committed: boolean,
  mode: "matching" | "missing" | "mismatch" | "multiple",
) {
  stubStorage();
  const requests: string[] = [];
  const fixture = await browser(server, (request, options) => {
    if (options?.method === "POST" && requestUrl(request).endsWith("/v1/accounts"))
      requests.push("create");
    return server.forward(request, options);
  });
  const factory = freshFactory();
  const old = tab(factory, 4);
  const rt = { ...fixture, db: tab(factory) };
  const key = rt.wasm.DeviceKey.generate();
  const code = server.invite(index);
  const body = {
    op_id: opId(),
    device_key: key.publicKey,
    device_name: "Legacy",
    invite_code: code,
  };
  const progress = {
    v: 1,
    kind: "dkg",
    name: "Legacy",
    invite: code,
    ops: { account: body.op_id, user: opId(), signer: opId() },
  };
  storage.set("rime.registration", JSON.stringify(progress));
  await seedDevice(old, key.publicKey, key.export());
  const detail = new Uint8Array(await crypto.subtle.digest("SHA-256", jsonBytes(body)));
  const rows =
    mode === "missing"
      ? []
      : mode === "mismatch"
        ? [opId()]
        : mode === "multiple"
          ? [body.op_id, opId()]
          : [body.op_id];
  await Promise.all(
    rows.map((id) =>
      rawPut(old, STORES.ops, id, {
        opId: id,
        kind: `${rt.origin} ${key.publicKey} POST /v1/accounts`,
        detail,
        createdAt: 0,
      }),
    ),
  );
  old.close();
  const account = committed
    ? await server.signed(key).request<{ account_id: string }>("POST", "/v1/accounts", body)
    : undefined;
  const found = await boot(rt);
  const resume = required(found.kind === "registering" ? found : undefined, "legacy registration");
  key.free();
  return {
    rt,
    key: resume.key,
    attempted: requests,
    code,
    account,
    progress,
    registration: Registration.resume(rt, resume.key, resume.saved),
  };
}

test.skipIf(!available).each([false, true])(
  "continues the verified legacy reservation (create already committed: %s)",
  async (committed) => {
    const old = await legacy(committed ? 1 : 0, committed, "matching");
    try {
      await expect(old.registration.run()).rejects.toBeInstanceOf(RegistrationInviteNeeded);
      const saved = await loadRegistrationProgress(old.rt.db, old.rt.origin, old.key.publicKey);
      expect(saved).toMatchObject({
        migrated: true,
        key: old.key.publicKey,
        progress: { ops: old.progress.ops },
      });
      expect(JSON.stringify(saved)).not.toContain(old.code);
      expect(storage.has("rime.registration")).toBe(false);
      expect(old.attempted).toEqual([]);
      const { account } = await old.registration.run(undefined, old.code);
      expect(account.key.publicKey).toBe(old.key.publicKey);
      expect(account.accountId).toBe(old.account?.account_id ?? account.accountId);
      expect(old.attempted).toEqual(["create"]);
    } finally {
      await old.registration.free();
      old.key.free();
      old.rt.db.close();
    }
  },
  40_000,
);

test.skipIf(!available)("v5 stops before opening an unverified account reservation", async () => {
  stubStorage();
  const requests: string[] = [];
  const rt = await browser(server, (request, options) => {
    requests.push(requestUrl(request));
    return server.forward(request, options);
  });
  const first = await Registration.start(rt, { kind: "dkg", name: "Stopped" });
  await first.free();
  const state = await boot(rt);
  const pending = required(state.kind === "registering" ? state : undefined, "v5 reservation");
  requests.length = 0;
  await rawPut(rt.db, STORES.meta, "registration-reservation", {
    v: 5,
    kind: "account",
    origin: rt.origin,
    key: pending.key.publicKey,
    accountOp: hex(9),
  });
  const before = await snapshotStorage(rt.db);
  await expect(boot(rt)).rejects.toBeInstanceOf(RegistrationUnverified);
  expect(await snapshotStorage(rt.db)).toEqual(before);
  expect(requests).toEqual([]);
  pending.key.free();
  rt.db.close();
});

test.skipIf(!available).each(["missing", "mismatch", "multiple"] as const)(
  "leaves %s legacy progress unchanged and stops before creation",
  async (mode) => {
    const old = await legacy(2, false, mode);
    try {
      await expect(old.registration.run()).rejects.toBeInstanceOf(RegistrationUnverified);
      expect(old.attempted).toEqual([]);
      expect(storage.get("rime.registration")).toBe(JSON.stringify(old.progress));
      await expect(
        loadRegistrationProgress(old.rt.db, old.rt.origin, old.key.publicKey),
      ).resolves.toBeUndefined();
    } finally {
      await old.registration.free();
      old.key.free();
      old.rt.db.close();
    }
  },
);

function lostCreateResponse(commit: boolean) {
  const accounts: string[] = [];
  const transport: typeof fetch = async (request, options) => {
    if (options?.method !== "POST" || !requestUrl(request).endsWith("/v1/accounts"))
      return server.forward(request, options);
    if (commit) {
      const response = await server.forward(request, options);
      const body: unknown = await response.json();
      if (
        response.ok &&
        body !== null &&
        typeof body === "object" &&
        "account_id" in body &&
        typeof body.account_id === "string"
      )
        accounts.push(body.account_id);
    }
    throw new Error("connection lost");
  };
  return { accounts, transport };
}

test.skipIf(!available).each([false, true])(
  "reuses the v5 reservation after losing the create response (committed: %s)",
  async (committed) => {
    stubStorage();
    const code = server.invite(committed ? 4 : 3);
    const lost = lostCreateResponse(committed);
    const current = await browser(server, lost.transport);
    const first = await Registration.start(current, { kind: "dkg", name: "New", invite: code });
    await expect(first.run()).rejects.toMatchObject({ code: "network" });
    await first.free();
    const rt = { ...current, transport: server.forward };
    const found = await boot(rt);
    const interrupted = required(
      found.kind === "registering" ? found : undefined,
      "v5 registration",
    );
    const saved = await loadRegistrationProgress(rt.db, rt.origin, interrupted.key.publicKey);
    expect(saved).toMatchObject({ migrated: false, progress: { ops: interrupted.saved.ops } });
    expect(JSON.stringify(saved)).not.toContain(code);
    expect(storage.has("rime.registration")).toBe(false);
    const resumed = Registration.resume(rt, interrupted.key, interrupted.saved);
    try {
      await expect(resumed.run()).rejects.toBeInstanceOf(RegistrationInviteNeeded);
      const { account } = await resumed.run(undefined, code);
      expect(account.key.publicKey).toBe(interrupted.key.publicKey);
      expect(lost.accounts).toEqual(committed ? [account.accountId, account.accountId] : []);
      await expect(
        loadRegistrationProgress(rt.db, rt.origin, interrupted.key.publicKey),
      ).resolves.toBeUndefined();
    } finally {
      await resumed.free();
      interrupted.key.free();
      rt.db.close();
    }
  },
  40_000,
);
