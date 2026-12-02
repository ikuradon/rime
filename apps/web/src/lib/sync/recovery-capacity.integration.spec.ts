import { afterAll, beforeAll, expect, test, vi } from "vite-plus/test";
import { devices, openCurrentDevice } from "../account/index.ts";
import {
  available,
  launchDeviceServer,
  type DeviceServer,
} from "../account/integration-support.ts";
import { BrowserSlotsFull, RecoveryKit } from "../account/recovery-kit.ts";
import { MAX_RECOVERY_BROWSERS } from "../account/recovery-capacity.ts";
import { RecoveryBrowser } from "../account/recovery.ts";
import { must } from "../storage/test-support.ts";
import { dispose, owner } from "./integration-support.ts";
import { createKit, device, emptyDb, wasmOf } from "./recovery.integration-support.ts";

// Preserve the API 1 fixtures when exercising product entry points.
vi.hoisted(() => {
  vi.stubEnv("VITE_RIME_JOB_PROTOCOL", "1");
});

let server: DeviceServer;
beforeAll(async () => {
  if (available) server = await launchDeviceServer();
}, 15_000);
afterAll(async () => {
  if (available) await server?.close();
});

async function seedFullAccount(account: string) {
  const wasm = await wasmOf();
  const keys = Array.from({ length: MAX_RECOVERY_BROWSERS - 1 }, () => {
    const key = wasm.DeviceKey.generate();
    try {
      return key.publicKey;
    } finally {
      key.free();
    }
  });
  server.seedBrowsers(account, keys);
  return must(keys[0]);
}

async function assertChoices(
  kit: RecoveryKit,
  browser: RecoveryBrowser,
  lost: string,
  kitKey: string,
) {
  const error: unknown = await kit.offer(browser.recipient()).catch((cause: unknown) => cause);
  if (!(error instanceof BrowserSlotsFull))
    throw new TypeError("expected a capacity conflict", { cause: error });
  expect(error.status).toBe(409);
  expect(error.browsers).toHaveLength(MAX_RECOVERY_BROWSERS);
  expect(error.browsers.some((entry) => entry.device_key === lost)).toBe(true);
  expect(
    error.browsers.every((entry) => entry.kind === "browser" && entry.state === "active"),
  ).toBe(true);
  await expect(kit.revokeLostBrowser(kitKey)).rejects.toMatchObject({ code: "conflict" });
}

async function supersedeKit(original: Awaited<ReturnType<typeof owner>>) {
  (await createKit(server, original)).file.fill(0);
}

async function finish(kit: RecoveryKit, browser: RecoveryBrowser) {
  await kit.offer(browser.recipient());
  await browser.activate();
  const capsule = await kit.handoff();
  await browser.stage(capsule);
  await kit.retire(capsule.head);
  expect(await browser.complete()).toBe(true);
}

test.skipIf(!available).each([
  { state: "active", index: 0, prepare: () => Promise.resolve() },
  { state: "revocation_pending", index: 1, prepare: supersedeKit },
])(
  "frees a browser slot and recovers with kit state $state",
  async ({ state, index, prepare }) => {
    const original = await owner(server, index);
    const file = await createKit(server, original);
    const { publicOrigin, forward, signed } = server;
    const web = emptyDb();
    const kitDb = emptyDb();
    try {
      await prepare(original);
      const survivor = await seedFullAccount(original.account);
      const ownerApi = signed(original.key);
      expect(device(await devices(ownerApi), file.key)?.state).toBe(state);
      const wasm = await wasmOf();
      const kit = await RecoveryKit.open(wasm, kitDb, publicOrigin, file.file, forward);
      try {
        const lost = original.key.publicKey;
        const browser = await RecoveryBrowser.open(wasm, web, publicOrigin, true, forward);
        try {
          await assertChoices(kit, browser, lost, file.key);
        } finally {
          await browser.release();
          browser.free();
        }
        expect(device(await devices(ownerApi), lost)?.state).toBe("active");
        expect(await kit.revokeLostBrowser(lost)).toBe(true);
        const resumed = await RecoveryBrowser.open(wasm, web, publicOrigin, true, forward);
        try {
          await finish(kit, resumed);
        } finally {
          resumed.free();
        }
        const newKey = await openCurrentDevice(wasm, web);
        try {
          const list = await devices(signed(newKey));
          expect(device(list, lost)?.state).toBe("revoked");
          expect(device(list, survivor)?.state).toBe("active");
          expect(device(list, file.key)?.state).toBe("revoked");
          expect(device(list, newKey.publicKey)?.state).toBe("active");
        } finally {
          newKey.free();
        }
      } finally {
        kit.free();
      }
    } finally {
      web.close();
      kitDb.close();
      file.file.fill(0);
      dispose(original);
    }
  },
  30_000,
);
