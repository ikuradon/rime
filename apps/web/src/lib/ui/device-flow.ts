// oxlint-disable eslint/max-lines -- both pairing roles and both modes meet in one flow module
import type { DeviceKind } from "@rime/api-types";
import {
  finishReshare,
  inviteTarget,
  offerDevice,
  pairingInvite,
  RecipientEnrollment,
  rememberDevice,
  reshareOperation,
  restartPairingState,
  retainedPin,
  sasTarget,
  storedSource,
  type DeviceKey,
  type SasRecipient,
  type SasSource,
} from "../account/index.ts";
import { ApiFailure, type ApiClient } from "../api/index.ts";
import { offerToRecipient, settleStarts, type OfferResult } from "../pairing/offer.ts";
import type { SasDriver, SasOutcome, SasView } from "../pairing/sas-driver.ts";
import { joinSourceSas, startRecipientSas } from "../pairing/sas-start.ts";
import { Trial, type TrialEnv } from "../pairing/trial.ts";
import { loadPairingIdentity, type PairingIdentity } from "../storage/index.ts";
import { openAccount, type Account } from "./account-flow.ts";
import { apiFor, type Runtime } from "./runtime.ts";

function trialEnv(rt: Runtime, origin: string): TrialEnv {
  return { db: rt.db, origin, locks: rt.locks };
}

// ---- 新しい端末として加わる（D2） ----

export interface Joining {
  attempt: RecipientEnrollment;
  invite: string;
  inviteUntil: number;
  /** この試行の所有権（排他ロックと世代）。終了・取消・切替で閉じる。 */
  trial?: Trial;
}

/**
 * 招待（rime-pair:…）を作る。すでにアカウントに入っていれば null。
 * 排他ロックと世代を先に取り、旧登録の片付けを済ませてから QR セッションを作る（設計 4.5.2）。
 */
export async function startJoining(rt: Runtime, key?: DeviceKey): Promise<Joining | null> {
  const deviceKey = key ?? rt.wasm.DeviceKey.generate();
  if (key === undefined) await rememberDevice(rt.db, deviceKey);
  const api = apiFor(rt, deviceKey);
  await api.server();
  const trial = await Trial.acquire(trialEnv(rt, api.origin), "d2", deviceKey.publicKey);
  try {
    const prepared = await prepareRecipient(rt, api, deviceKey, key !== undefined);
    if (prepared === null) {
      await trial.close("already-active");
      return null;
    }
    await trial.begin("qr");
    const attempt =
      prepared.pin === undefined
        ? new RecipientEnrollment(rt.wasm, rt.db, api, deviceKey, "browser", {
            guard: () => trial.guard(),
          })
        : await RecipientEnrollment.withPin(rt.wasm, rt.db, api, deviceKey, prepared.pin, {
            guard: () => trial.guard(),
          });
    trial.onClose(() => {
      attempt.free();
    });
    return { attempt, invite: attempt.invite(), inviteUntil: attempt.inviteUntil, trial };
  } catch (error) {
    await trial.close("start-failed");
    throw error;
  }
}

/**
 * 旧登録の状態を調べて片付ける。すでに有効なら null。保持できる A があればその pin を返す。
 * サーバがこの鍵をまだ知らないとき（unauthorized/forbidden）は最初から。
 */
async function prepareRecipient(
  rt: Runtime,
  api: ApiClient,
  key: DeviceKey,
  resuming: boolean,
): Promise<{ pin: PairingIdentity | undefined } | null> {
  if (!resuming) return { pin: undefined };
  try {
    const state = await restartPairingState(rt.wasm, rt.db, api, key, true);
    return state.status === "active" ? null : { pin: state.pin };
  } catch (error) {
    if (error instanceof ApiFailure && ["unauthorized", "forbidden"].includes(error.code)) {
      return { pin: undefined };
    }
    throw error;
  }
}

export interface SasJoining {
  trial: Trial;
  driver: SasDriver;
  key: DeviceKey;
  api: ApiClient;
  pin: PairingIdentity | undefined;
}

/** 「絵文字で照合する」（D2）。sid は記録と試行枠の消費のあとで作られる。null はすでに有効。 */
export async function startSasJoining(
  rt: Runtime,
  key: DeviceKey | undefined,
  onView: (view: SasView) => void,
): Promise<SasJoining | null> {
  const deviceKey = key ?? rt.wasm.DeviceKey.generate();
  if (key === undefined) await rememberDevice(rt.db, deviceKey);
  const api = apiFor(rt, deviceKey);
  await api.server();
  const trial = await Trial.acquire(trialEnv(rt, api.origin), "d2", deviceKey.publicKey);
  try {
    const prepared = await prepareRecipient(rt, api, deviceKey, key !== undefined);
    if (prepared === null) {
      await trial.close("already-active");
      return null;
    }
    const pin =
      prepared.pin === undefined
        ? undefined
        : await retainedPin(rt.wasm, rt.db, deviceKey, prepared.pin);
    const driver = await startRecipientSas({
      wasm: rt.wasm,
      api,
      key: deviceKey,
      trial,
      onView,
      ...(pin === undefined ? {} : { pin }),
    });
    trial.onClose(() => {
      driver.stop();
    });
    driver.start();
    return { trial, driver, key: deviceKey, api, pin: prepared.pin };
  } catch (error) {
    await trial.close("start-failed");
    throw error;
  }
}

/** 照合が済んだ D2 の、A/B を開く側。この先は QR と同じ pollJoining で進める。 */
export function sasRecipient(
  rt: Runtime,
  joining: SasJoining,
  outcome: Extract<SasOutcome, { ok: true }>,
): RecipientEnrollment {
  const attempt = RecipientEnrollment.fromSas(
    rt.wasm,
    rt.db,
    joining.api,
    joining.key,
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- D2 の finish は SasRecipient を返す
    outcome.handle as SasRecipient,
    {
      until: outcome.enrollment,
      guard: () => joining.trial.guard(),
      ...(joining.pin === undefined ? {} : { pin: joining.pin }),
    },
  );
  joining.trial.onClose(() => {
    attempt.free();
  });
  return attempt;
}

/**
 * D2 の切替・取消。まず世代を閉じ（送受信と表示が止まる）、そのあと自鍵の状態を照会して、
 * 放棄した pending の登録を取り消す。保持中の A は残す（設計 4.5.3）。
 */
export async function abandonJoining(
  rt: Runtime,
  trial: Trial | undefined,
  key: DeviceKey,
  reason: string,
): Promise<void> {
  await trial?.close(reason);
  const api = apiFor(rt, key);
  try {
    await restartPairingState(rt.wasm, rt.db, api, key, true);
  } catch (error) {
    // サーバがまだこの鍵を知らなければ、片付ける登録もない。
    if (!(error instanceof ApiFailure && ["unauthorized", "forbidden"].includes(error.code))) {
      throw error;
    }
  }
}

/** 既存の端末が追加を終えたか確かめる。まだなら null（呼び出し側が間をおいて繰り返す）。 */
export async function pollJoining(
  rt: Runtime,
  attempt: RecipientEnrollment,
): Promise<{ account: Account; persistent: boolean } | null> {
  try {
    const identity = await attempt.finishBrowser(navigator.storage, true);
    const { persistent, ...pin } = identity;
    return { account: openAccount(rt, attempt.key, identity.accountId, pin), persistent };
  } catch (error) {
    // 既存の端末がまだ追加を始めていない間は、サーバがこの鍵を知らない（unauthorized/forbidden）。
    // 待っている状態なので、エラーにしない。
    if (
      error instanceof ApiFailure &&
      ["not_found", "unauthorized", "forbidden"].includes(error.code)
    )
      return null;
    throw error;
  }
}

// ---- 既存の端末から追加する（D1） ----

export interface AddedDevice {
  /** 相手が有効になったあとの後片付け。試行の所有権も手放す。 */
  finish(): Promise<void>;
  /** 途中で手放すとき（時間切れ・取消）。 */
  close(reason: string): Promise<void>;
}

/** QR の招待で追加する（D1）。復旧キットは従来どおり。 */
export async function addDevice(
  account: Account,
  inviteUri: string,
  name: string,
  kind: DeviceKind,
): Promise<AddedDevice> {
  const { rt, api, key, accountId, identity } = account;
  const source = storedSource(rt.wasm, rt.db, key, accountId, identity.anchor);
  if (kind === "recovery_kit") {
    const operations = { user: reshareOperation(), signer: reshareOperation() };
    const pairs = await offerDevice(rt.wasm, rt.db, api, source, inviteUri, name, kind, operations);
    return {
      async finish() {
        await finishReshare(rt.db, api, pairs.user.enrollmentId, operations.user);
        await finishReshare(rt.db, api, pairs.signer.enrollmentId, operations.signer);
      },
      close: () => Promise.resolve(),
    };
  }
  // 招待の検査を先に済ませる（検査に失敗する間は排他ロックも取らない）。
  const invite = pairingInvite(inviteUri, api.origin);
  const trial = await Trial.acquire(trialEnv(rt, api.origin), "d1", key.publicKey);
  try {
    await trial.begin("qr");
    const result = await offerToRecipient(
      { wasm: rt.wasm, db: rt.db, api, source, trial },
      { target: inviteTarget(rt.wasm, key, invite), name },
    );
    return added(account, trial, result);
  } catch (error) {
    await trial.close("add-failed");
    throw error;
  }
}

function added(account: Account, trial: Trial, result: OfferResult): AddedDevice {
  return {
    async finish() {
      try {
        if (result.kind === "started") await result.finish();
      } finally {
        await trial.close("done");
      }
    },
    /** 世代を閉じてから、既知の登録 ID を取り消す。結果が不明な開始は次の開始が待つ（4.5.3）。 */
    async close(reason) {
      await trial.close(reason);
      if (result.kind === "started") {
        await settleStarts({ api: account.api, db: account.rt.db }, result.recipientKey).catch(
          () => {},
        );
      }
    },
  };
}

export interface SasAdding {
  trial: Trial;
  driver: SasDriver;
}

/** 「絵文字で照合する」（D1）。入力した sid の記録と試行枠の消費が、通信より先。 */
export async function startSasAdding(
  account: Account,
  sid: string,
  onView: (view: SasView) => void,
): Promise<SasAdding> {
  const { rt, api, key, accountId } = account;
  const trial = await Trial.acquire(trialEnv(rt, api.origin), "d1", key.publicKey);
  const driver = await joinSourceSas({ wasm: rt.wasm, api, key, trial, onView }, sid, accountId);
  trial.onClose(() => {
    driver.stop();
  });
  driver.start();
  return { trial, driver };
}

/** 照合が済んだら、固定された相手の鍵と account だけに A/B（または B だけ）を始める。 */
export async function addAfterSas(
  account: Account,
  adding: SasAdding,
  outcome: Extract<SasOutcome, { ok: true }>,
  name: string,
): Promise<AddedDevice> {
  const { rt, api, key, accountId, identity } = account;
  const source = storedSource(rt.wasm, rt.db, key, accountId, identity.anchor);
  const result = await offerToRecipient(
    { wasm: rt.wasm, db: rt.db, api, source, trial: adding.trial },
    {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- D1 の finish は SasSource を返す
      target: sasTarget(outcome.handle as SasSource),
      name,
      until: outcome.enrollment,
    },
  );
  return added(account, adding.trial, result);
}

/** 保存済みの識別（A の pin）。画面が B のやり直しを案内するのに使う。 */
export function retainedIdentity(
  rt: Runtime,
  key: DeviceKey,
): Promise<PairingIdentity | undefined> {
  return loadPairingIdentity(rt.db, rt.origin, key.publicKey);
}
