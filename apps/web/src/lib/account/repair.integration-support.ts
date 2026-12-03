// oxlint-disable import/max-dependencies, eslint/max-lines -- Shared fixtures for the F9 integration tests against the real server.
// F9 R-b の結合試験の共通の準備（本物のサーバ、shared）。試験だけの書き手を含み、製品には入らない。
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "vite-plus/test";
import {
  currentSyncRules,
  MAX_EPOCH_WRAPS_PER_REQUEST,
  type SyncHead,
  type SyncKeyWraps,
  type SyncRecords,
} from "@rime/api-types";
import { ApiClient, ApiFailure, opId } from "../api/index.ts";
import { freshFactory, tab } from "../storage/test-support.ts";
import type { Connection } from "../storage/index.ts";
import { addDevice, pollJoining, startJoining } from "../ui/device-flow.ts";
import { syncMembership } from "../ui/membership.ts";
import type { Account } from "../ui/account-flow.ts";
import { append } from "../ui/client-settings.ts";
import { browser, required } from "../ui/flow-support.ts";
import { settingsOf } from "../ui/session-support.ts";
import { wasmForSync } from "../sync/signed-record-support.ts";
import type { SyncWasm } from "../sync/wasm.ts";
import { checkpointState } from "../sync/checkpoint.ts";
import { memberRoles } from "../sync/rotate.ts";
import { carriedApprovalIndex, emptyState, type State } from "../sync/state.ts";
import { recordTags } from "../sync/record-tags.ts";
import type { LogRecord } from "../sync/types.ts";
import { encodeLogRecord } from "../sync/wire.ts";
import type { launchDeviceServer } from "./integration-support.ts";
import { fixtureRecipient } from "./integration-support.ts";
import { devices, KitEnrollment } from "./index.ts";
import { openCurrentDevice } from "./pairing-state.ts";
import { RecoveryBrowser } from "./recovery.ts";
import type { KitWasm } from "./recovery-kit.ts";

export type Server = Awaited<ReturnType<typeof launchDeviceServer>>;
export const kitOrigin = "https://kit.rime.example";

/** Push の登録の経路を本物の検査の先まで通すための、ループバックの開発用 CA（DER）。 */
export function loopbackPushCa(): { file: string; remove(): void } {
  const directory = mkdtempSync(join(tmpdir(), "rime-f9-push-"));
  const pem = join(directory, "ca.pem");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=rime-f9",
      "-keyout",
      join(directory, "key.pem"),
      "-out",
      pem,
    ],
    { stdio: "ignore" },
  );
  const file = join(directory, "ca.der");
  execFileSync("openssl", ["x509", "-in", pem, "-outform", "DER", "-out", file], {
    stdio: "ignore",
  });
  return {
    file,
    remove: () => {
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

export function kitWasm(): Promise<KitWasm> {
  return wasmForSync();
}

export const v2 = (server: Server, key: Parameters<Server["signed"]>[0]) =>
  new ApiClient(server.publicOrigin, 2, key, server.forward);

export async function createKit(
  server: Server,
  owner: Account,
  name = "f9-kit.rime",
): Promise<Uint8Array & { key?: string }> {
  const wasm = await kitWasm();
  const key = wasm.DeviceKey.generate();
  const db = tab(freshFactory());
  const recipient = await fixtureRecipient(wasm, db, v2(server, key), key, "recovery_kit");
  const kit = new KitEnrollment(recipient);
  try {
    const job = await addDevice(owner, recipient.invite(), "Kit", "recovery_kit");
    try {
      const file = await kit.activate((bytes) => server.saveKit(name, bytes));
      return Object.assign(new Uint8Array(file), { key: key.publicKey });
    } finally {
      await job.finish();
    }
  } finally {
    kit.free();
    recipient.free();
    key.free();
    db.close();
  }
}

/** 試験だけの書き手。公開部が正当な、読めない X と後続の読める記録を作れる。 */
export async function appendMarked(
  owner: Pick<Account, "api" | "key" | "accountId">,
  after: SyncHead,
  contents: Uint8Array | LogRecord,
) {
  const record = await markedFixtureRecord(owner, after, contents);
  const reply = await owner.api.request<{ result: string }>("POST", "/v1/sync/records", {
    op_id: opId(),
    record,
  });
  expect(reply.result).toBe("appended");
  return record.header;
}

export async function markedFixtureRecord(
  owner: Pick<Account, "api" | "key" | "accountId">,
  after: SyncHead,
  contents: Uint8Array | LogRecord,
) {
  const wasm = await kitWasm();
  const { wraps } = await owner.api.request<SyncKeyWraps>("GET", "/v1/sync/keys/self");
  const wrap = wraps.at(-1);
  if (!wrap) throw new Error("no epoch keys");
  const keys = wasm.openWrap(owner.key, owner.accountId, wrap);
  try {
    const raw = contents instanceof Uint8Array;
    return wasm.sealRecord(
      owner.key,
      keys,
      {
        after,
        created_at: owner.api.now(),
        unique_tags: raw ? [] : recordTags(keys, contents),
        rules_id: currentSyncRules().rules_id,
      },
      raw ? contents : encodeLogRecord(contents, 2),
    );
  } finally {
    keys.free();
  }
}

export async function addSecondBrowser(server: Server, owner: Account): Promise<Account> {
  const second = { ...(await browser(server)), protocol: 2 as const };
  const joining = required(await startJoining(second), "a pairing attempt");
  const offered = await addDevice(owner, joining.invite, "Phone", "browser");
  const joined = required(await pollJoining(second, joining.attempt), "an active second browser");
  await offered.finish();
  await syncMembership(owner);
  return joined.account;
}

/** API 2 の接続（承認・セッションの開始・確定）。復旧の後には戻らないはずの許可。 */
export async function connectClient(owner: Account, key: string): Promise<void> {
  const settings = settingsOf(owner);
  const operationId = opId();
  await append(settings, {
    kind: "approve_session",
    client: key,
    operationId,
    expectedGeneration: 0,
    effect: { kind: "reauthorize", permissionsV2: { signKinds: [1], crypto: [] } },
  });
  await settings.api.request("POST", "/v1/sessions", {
    op_id: operationId,
    account_id: settings.accountId,
    client_key: key,
    expected_generation: 0,
  });
  await append(settings, { kind: "confirm_session", operationId });
}

export async function headAfter(owner: Account): Promise<SyncHead> {
  const page = await owner.api.request<{ head: SyncHead }>("GET", "/v1/sync/records/after/0");
  return page.head;
}

export function expectUnavailable(work: Promise<unknown>) {
  return expect(work).rejects.toSatisfy(
    (error) => error instanceof ApiFailure && error.code === "unavailable",
  );
}

export async function newBrowser(
  server: Server,
  db: Connection,
  fetcher: typeof fetch = server.forward,
  canStart = true,
) {
  const wasm = await kitWasm();
  const opened = await RecoveryBrowser.open(
    wasm,
    db,
    server.publicOrigin,
    canStart,
    fetcher,
    undefined,
    2,
  );
  return { opened, key: await openCurrentDevice(wasm, db) };
}

/** 公開鎖の最後の checkpoint の世代とメンバー版（試験だけの書き手が同じ版で次の世代を出すため）。 */
async function lastCheckpoint(
  api: Account["api"],
): Promise<{ epoch: number; memberVersion: number }> {
  let after = 0;
  let last: { epoch: number; memberVersion: number } | undefined;
  for (;;) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- pages are read in order
    const page = await api.request<SyncRecords>("GET", `/v1/sync/records/after/${after}`);
    for (const entry of page.records) {
      if (entry.kind === "checkpoint")
        last = { epoch: entry.checkpoint.epoch, memberVersion: entry.checkpoint.member_version };
      after = (entry.kind === "record" ? entry.record.header : entry.header).seq;
    }
    if (page.records.length === 0 || after >= page.head.seq) break;
  }
  if (last === undefined) throw new Error("no checkpoint");
  return last;
}

/**
 * 試験だけの書き手: 現行の規則の印を付けた通常の世代の公開（範囲 X〜H の中の通常の checkpoint、または checkpoint の X）。
 * 本文は `body`（既定は空の状態）、持ち越しの印は本文の承認・履歴の印。メンバーは今の端末一覧の役割。書き手の記録は
 * X で止まっているので、製品の rotate は使えない。
 */
export async function rotateMarked(
  owner: Pick<Account, "api" | "key" | "accountId">,
  after: SyncHead,
  body: State = emptyState(),
): Promise<{ head: SyncHead; anchor: Uint8Array }> {
  const wasm = await kitWasm();
  const { api, key, accountId } = owner;
  const { epoch, memberVersion } = await lastCheckpoint(api);
  const list = await devices(api);
  const { publishers, recoverers } = memberRoles(list, api.now());
  const next = epoch + 1;
  const keys = wasm.EpochKeys.generate(accountId, BigInt(next));
  const carried = [...carriedApprovalIndex(keys, body).keys()];
  const sealed = wasm.sealCheckpoint(
    key,
    keys,
    {
      member_version: memberVersion,
      members: [...publishers, ...recoverers],
      publishers,
      recoverers,
      base: after,
      candidate: wasm.newCandidate(),
      created_at: api.now(),
      carried_tags: carried,
      rules_id: currentSyncRules().rules_id,
    },
    checkpointState(body, [], 3),
    [],
  );
  try {
    const publish = sealed.publish(opId());
    for (const part of sealed.parts)
      // oxlint-disable-next-line eslint/no-await-in-loop -- parts are staged in order
      await api.request("POST", `/v1/sync/epochs/${next}/parts`, part);
    for (let start = 0; start < sealed.wraps.length; start += MAX_EPOCH_WRAPS_PER_REQUEST)
      // oxlint-disable-next-line eslint/no-await-in-loop -- wraps are staged in order
      await api.request("POST", `/v1/sync/epochs/${next}/wraps`, {
        epoch: next,
        candidate: publish.candidate,
        member_version: publish.member_version,
        base: publish.base,
        wraps: sealed.wraps.slice(start, start + MAX_EPOCH_WRAPS_PER_REQUEST),
      });
    const head = await api.request<SyncHead>("POST", "/v1/sync/epochs", publish);
    return { head, anchor: sealedAnchorBytes(sealed) };
  } finally {
    sealed.free();
  }
}

function sealedAnchorBytes(sealed: ReturnType<SyncWasm["sealCheckpoint"]>): Uint8Array {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- This fixture uses the generated WASM SealedCheckpoint, whose anchor() is omitted from the writer interface.
  const checkpoint = sealed as typeof sealed & {
    anchor(): ReturnType<SyncWasm["TrustAnchor"]["fromBytes"]>;
  };
  const anchor = checkpoint.anchor();
  try {
    return anchor.toBytes();
  } finally {
    anchor.free();
  }
}
