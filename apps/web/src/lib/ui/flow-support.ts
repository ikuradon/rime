// oxlint-disable import/max-dependencies -- 二つのブラウザの画面関数と試験の環境を一か所で組む
import { expect, vi } from "vite-plus/test";
import { devices } from "../account/index.ts";
import type { DeviceServer } from "../account/integration-support.ts";
import { freshFactory, tab } from "../storage/test-support.ts";
import { FakeLocks, locksOf } from "../pairing/integration-support.ts";
import { wasmForSync } from "../sync/signed-record-support.ts";
import { boot, type Account } from "./account-flow.ts";
import { Registration } from "./registration-flow.ts";
import { addDevice, pollJoining, startJoining } from "./device-flow.ts";
import { syncMembership } from "./membership.ts";
import type { AppWasm, Runtime } from "./runtime.ts";

export const storage = new Map<string, string>();

/** 画面が使う localStorage の代わり。 */
export function stubStorage(): void {
  storage.clear();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
    key: (index: number) => [...storage.keys()][index] ?? null,
    get length() {
      return storage.size;
    },
  });
}

export function required<T>(value: T | null | undefined, what: string): T {
  if (value === null || value === undefined) throw new Error(`expected ${what}`);
  return value;
}

/** 別々の IndexedDB を持つブラウザ 1 台。 */
export async function browser(server: DeviceServer, transport?: typeof fetch): Promise<Runtime> {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- one wasm module, several views
  const wasm = (await wasmForSync()) as unknown as AppWasm;
  return {
    wasm,
    db: tab(freshFactory()),
    origin: server.publicOrigin,
    transport: transport ?? server.forward,
    // 各ブラウザは自分の排他ロックを持つ（実際のブラウザでも別のプロファイルは別）。
    locks: locksOf(new FakeLocks()),
  };
}

export async function registerOwner(server: DeviceServer, invite: number): Promise<Account> {
  const rt = await browser(server);
  const registration = await Registration.start(rt, {
    kind: "dkg",
    name: "Laptop",
    invite: server.invite(invite),
  });
  const { account } = await registration.run();
  await syncMembership(account);
  expect((await boot(rt)).kind).toBe("ready");
  return account;
}

/** 新しい端末が招待を作り、既存の端末が追加を承認して、新しい端末が有効になるまで。 */
export async function addSecondBrowser(
  server: DeviceServer,
  owner: Account,
): Promise<Account & { runtime: Runtime }> {
  const second = await browser(server);
  const joining = required(await startJoining(second), "a pairing attempt");
  expect(joining.invite.startsWith("rime-pair:")).toBe(true);
  const offered = await addDevice(owner, joining.invite, "Phone", "browser");
  const joined = required(await pollJoining(second, joining.attempt), "an active second browser");
  await offered.finish();
  await syncMembership(owner);
  expect((await devices(owner.api)).devices.filter((d) => d.state === "active")).toHaveLength(2);
  expect((await boot(second)).kind).toBe("ready");
  return { ...joined.account, runtime: second };
}

/** 接続済みのクライアントを権限ログに作る（NIP-46 の connect を承認したあとの状態）。 */
export async function connectClient(owner: Account, client: string): Promise<void> {
  const permissions = { methods: ["sign_event"] as const, kinds: [{ from: 1, to: 1 }] };
  const first = await owner.log.catchUp();
  expect(first.result).toBe("current");
  const connect = {
    kind: "decision",
    client,
    requestId: `ui-connect-${client.slice(0, 8)}`,
    requestHash: "ee".repeat(32),
    jobId: `${client.slice(0, 2)}${"ff".repeat(31)}`,
    decision: { kind: "allow" },
    effect: { kind: "connect", permissions },
  } as const;
  const after = required(first.result === "current" ? first.snapshot : null, "a snapshot");
  expect(await owner.log.appendDecision(after, connect)).toMatchObject({ result: "appended" });
  const next = await owner.log.catchUp();
  const snapshot = required(next.result === "current" ? next.snapshot : null, "a snapshot");
  await owner.log.appendDecision(snapshot, { kind: "confirm", jobId: connect.jobId });
}
