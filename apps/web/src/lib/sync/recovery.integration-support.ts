/* oxlint-disable eslint/max-lines -- the shared recovery test rig */
import type { DeviceList } from "@rime/api-types";
import { expect } from "vite-plus/test";
import {
  KitEnrollment,
  RecipientEnrollment,
  offerDevice,
  reshareOperation,
  storedSource,
} from "../account/index.ts";
import type { DeviceServer } from "../account/integration-support.ts";
import { RecoveryKit, activateReplacementKit, type KitWasm } from "../account/recovery-kit.ts";
import { RecoveryBrowser } from "../account/recovery.ts";
import { freshFactory, tab, testWriter } from "../storage/test-support.ts";
import { publishMembership } from "./membership.ts";
import type { owner } from "./integration-support.ts";
import { wasmForSync } from "./signed-record-support.ts";

export const emptyDb = () => tab(freshFactory());

export function wasmOf(): Promise<KitWasm> {
  return wasmForSync();
}

// oxlint-disable-next-line eslint/max-lines-per-function -- one kit from offer to file
export async function createKit(
  server: DeviceServer,
  ownerDevice: Awaited<ReturnType<typeof owner>>,
) {
  const wasm = await wasmOf();
  const { publicOrigin, forward, signed } = server;
  const { db, account, anchor } = ownerDevice;
  const source = storedSource(wasm, db, ownerDevice.key, account, anchor);
  const kitKey = wasm.DeviceKey.generate();
  const kitDb = emptyDb();
  const recipient = new RecipientEnrollment(
    wasm,
    testWriter(kitDb),
    signed(kitKey),
    kitKey,
    "recovery_kit",
  );
  const kit = new KitEnrollment(recipient);
  const api = signed(source.key);
  try {
    await offerDevice(
      wasm,
      testWriter(db),
      api,
      source,
      recipient.invite(),
      "Kit",
      "recovery_kit",
      {
        user: reshareOperation(),
        signer: reshareOperation(),
      },
    );
    let file = new Uint8Array();
    await activateReplacementKit(
      wasm,
      kitDb,
      publicOrigin,
      kit,
      async (bytes) => {
        file = new Uint8Array(await server.saveKit(kitKey.publicKey, bytes));
        return file;
      },
      async () => {
        await publishMembership({ wasm, db, api, accountId: account, anchor, key: source.key });
      },
      forward,
    );
    return { file, key: kitKey.publicKey, generation: recipient.kitGeneration() };
  } finally {
    kit.free();
    recipient.free();
    kitKey.free();
    kitDb.close();
  }
}

export async function beginRecovery(
  server: DeviceServer,
  file: Uint8Array,
  fetcher = server.forward,
  web = emptyDb(),
) {
  const wasm = await wasmOf();
  const { publicOrigin, forward } = server;
  const kitDb = emptyDb();
  const kit = await RecoveryKit.open(wasm, kitDb, publicOrigin, file, forward);
  const browser = await RecoveryBrowser.open(wasm, web, publicOrigin, true, fetcher);
  const id = browser.recipient().deviceKey;
  await kit.offer(browser.recipient());
  return { wasm, web, kitDb, kit, browser, id };
}

export function device(list: DeviceList, id: string) {
  return list.devices.find((entry) => entry.device_key === id);
}

export async function recover(server: DeviceServer, file: Uint8Array) {
  const attempt = await beginRecovery(server, file);
  const { browser, kit, kitDb } = attempt;
  try {
    await browser.activate();
    const capsule = await kit.handoff();
    await browser.stage(capsule);
    await kit.retire(capsule.head);
    const completed = await browser.complete();
    return { ...attempt, completed };
  } finally {
    kit.free();
    kitDb.close();
  }
}

export async function replaceKit(
  server: DeviceServer,
  attempt: Awaited<ReturnType<typeof beginRecovery>>,
) {
  const { wasm, browser, web } = attempt;
  const key = wasm.DeviceKey.generate();
  const db = emptyDb();
  const recipient = new RecipientEnrollment(
    wasm,
    testWriter(db),
    server.signed(key),
    key,
    "recovery_kit",
  );
  const enrollment = new KitEnrollment(recipient);
  try {
    await browser.offerReplacement(recipient.invite());
    let file = new Uint8Array();
    let saves = 0;
    const activate = (publish: () => Promise<void>) =>
      activateReplacementKit(
        wasm,
        db,
        server.publicOrigin,
        enrollment,
        async (bytes) => {
          saves += 1;
          file = new Uint8Array(await server.saveKit("replacement", bytes));
          return file;
        },
        publish,
        server.forward,
      );
    await expect(
      activate(() => Promise.reject(new Error("interrupted publication"))),
    ).rejects.toThrow("interrupted publication");
    await activate(() => retryPublication(server, wasm, web, key.publicKey));
    expect(saves).toBe(1);
    return file;
  } finally {
    enrollment.free();
    recipient.free();
    key.free();
    db.close();
  }
}

async function retryPublication(
  server: DeviceServer,
  wasm: KitWasm,
  web: ReturnType<typeof emptyDb>,
  key: string,
): Promise<void> {
  const browser = await RecoveryBrowser.open(wasm, web, server.publicOrigin, false, server.forward);
  try {
    await browser.publishReplacement(key);
  } finally {
    browser.free();
  }
}
