// oxlint-disable eslint/max-lines, import/max-dependencies -- both pairing roles and both modes meet in one flow module
import type { DeviceKind } from "@rime/api-types";
import {
  devices,
  inviteTarget,
  openCurrentDevice,
  pairingInvite,
  pendingEnrollments,
  RecipientEnrollment,
  rememberDevice,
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
import { guardedApi, type Timely } from "../pairing/guarded-api.ts";
import { joinSourceSas, startRecipientSas } from "../pairing/sas-start.ts";
import { Trial, type TrialEnv } from "../pairing/trial.ts";
import {
  clearPairingIdentity,
  loadCurrentDeviceKey,
  loadPairingIdentity,
  type PairingIdentity,
} from "../storage/index.ts";
import { openAccount, type Account } from "./account-flow.ts";
import { addRecoveryKit } from "./kit-device.ts";
import { apiFor, type Runtime } from "./runtime.ts";
import { sleep } from "./time.ts";

function trialEnv(rt: Runtime, origin: string): TrialEnv {
  return { db: rt.db, origin, locks: rt.locks, ...rt.pairingTiming };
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
 * 排他ロックを取ってから、この端末の鍵を決める。すでに保存された現行の鍵があればそれを使い、
 * なければ作って保存する。ロックを取れなかったタブは、鍵を読みも書きもしない（設計 4.5.2）。
 */
async function resolveDeviceKey(
  rt: Runtime,
  trial: Trial,
): Promise<{ key: DeviceKey; existed: boolean }> {
  const stored = await loadCurrentDeviceKey(rt.db);
  if (stored !== null) {
    stored.bytes.fill(0);
    return { key: await openCurrentDevice(rt.wasm, rt.db), existed: true };
  }
  const key = rt.wasm.DeviceKey.generate();
  // 世代はまだない。排他の所有（リース）だけを書き込みの中で確かめる。
  await rememberDevice(trial.ownerWriter(), key);
  return { key, existed: false };
}

/**
 * 招待（rime-pair:…）を作る。すでにアカウントに入っていれば null。
 * 排他ロックを先に取り、世代を進め、旧登録の片付けを済ませてから QR セッションを作る（設計 4.5.2）。
 * `lifetime`（画面の寿命）が終わると、開始の途中でも照合・送信・待機が止まり、ロックを手放す。
 */
export async function startJoining(rt: Runtime, lifetime?: AbortSignal): Promise<Joining | null> {
  const trial = await Trial.acquire(trialEnv(rt, rt.origin), "d2");
  let settled: DeviceKey | undefined;
  // 画面の寿命が先に尽きても、鍵が決まっていれば旧登録の片付けまで一人で閉じる。
  trial.setCleanup(() =>
    settled === undefined ? Promise.resolve() : settleRecipient(rt, trial, settled),
  );
  trial.bindLifetime(lifetime);
  try {
    const { key, existed } = await resolveDeviceKey(rt, trial);
    settled = key;
    trial.bindKey(key.publicKey);
    await trial.begin("qr");
    const base = apiFor(rt, key);
    const api = guardedApi(base, trial);
    await api.server();
    const prepared = await prepareRecipient(rt, trial, api, key, existed);
    if (prepared === null) {
      await trial.close("already-active");
      return null;
    }
    await trial.guard();
    const options = {
      guard: () => trial.guard(),
      guardTransport: (client: ApiClient, timely: Timely | undefined) =>
        guardedApi(client, trial, timely),
    };
    const attempt =
      prepared.pin === undefined
        ? new RecipientEnrollment(rt.wasm, trial.writer(), base, key, "browser", options)
        : await RecipientEnrollment.withPin(
            rt.wasm,
            trial.writer(),
            base,
            key,
            prepared.pin,
            options,
          );
    trial.onClose(() => {
      attempt.free();
    });
    return { attempt, invite: attempt.invite(), inviteUntil: attempt.inviteUntil, trial };
  } catch (error) {
    await trial.closeSettled("start-failed").catch(() => {});
    throw error;
  }
}

/**
 * 旧登録の状態を調べて片付ける。すでに有効なら null。保持できる A があればその pin を返す。
 * 取消のあとで pending を取り直し、放棄した登録が残っていれば開始を保留する（設計 4.5.3）。
 * サーバがこの鍵をまだ知らないとき（unauthorized/forbidden）は最初から。
 */
async function prepareRecipient(
  rt: Runtime,
  trial: Trial,
  api: ApiClient,
  key: DeviceKey,
  resuming: boolean,
): Promise<{ pin: PairingIdentity | undefined } | null> {
  if (!resuming) return { pin: undefined };
  let pin: PairingIdentity | undefined;
  try {
    const state = await restartPairingState(rt.wasm, trial.writer(), api, key, true);
    if (state.status === "active") return null;
    pin = state.pin;
  } catch (error) {
    // サーバがこの鍵をまだ知らないときは最初から（ただし下の二度目の確認は行う）。
    if (!(error instanceof ApiFailure && ["unauthorized", "forbidden"].includes(error.code))) {
      throw error;
    }
  }
  try {
    // 取消のあとの二度目の確認。一度目の直後に旧登録の開始が成立していれば、ここで見つかる。
    await assertNoStrays(api, pin);
  } catch (error) {
    if (!(error instanceof ApiFailure && ["unauthorized", "forbidden"].includes(error.code))) {
      throw error;
    }
  }
  return { pin };
}

/** 取消のあとで一覧を取り直し、放棄した登録（保持する A 以外）が残っていないことを確かめる。 */
async function assertNoStrays(api: ApiClient, pin: PairingIdentity | undefined): Promise<void> {
  const { enrollments } = await pendingEnrollments(api);
  if (enrollments.some((entry) => pin === undefined || entry.purpose === "signer")) {
    throw new ApiFailure("conflict");
  }
}

export interface SasJoining {
  trial: Trial;
  driver: SasDriver;
  key: DeviceKey;
  /** 世代の検査を付ける前のクライアント（時計の補正は共有する）。 */
  api: ApiClient;
  pin: PairingIdentity | undefined;
}

/** この端末はすでにアカウントに入っている。 */
class AlreadyActive extends Error {}

/**
 * 「絵文字で照合する」（D2）。ロック → 鍵 → 試行枠の消費と sid の記録 → その後で通信（時計合わせ、
 * 旧登録の片付け）→ 秘密の生成、の順。null はすでに有効。`lifetime` が終わると開始の途中でも止まる。
 */
export async function startSasJoining(
  rt: Runtime,
  onView: (view: SasView) => void,
  lifetime?: AbortSignal,
): Promise<SasJoining | null> {
  const trial = await Trial.acquire(trialEnv(rt, rt.origin), "d2");
  let settled: DeviceKey | undefined;
  trial.setCleanup(() =>
    settled === undefined ? Promise.resolve() : settleRecipient(rt, trial, settled),
  );
  trial.bindLifetime(lifetime);
  try {
    const { key, existed } = await resolveDeviceKey(rt, trial);
    settled = key;
    trial.bindKey(key.publicKey);
    const api = apiFor(rt, key);
    let kept: PairingIdentity | undefined;
    const driver = await startRecipientSas({
      wasm: rt.wasm,
      api,
      key,
      trial,
      onView,
      afterRecord: async () => {
        const guarded = guardedApi(api, trial);
        await guarded.server();
        const prepared = await prepareRecipient(rt, trial, guarded, key, existed);
        if (prepared === null) throw new AlreadyActive();
        kept = prepared.pin;
        return prepared.pin === undefined
          ? undefined
          : retainedPin(rt.wasm, rt.db, key, prepared.pin);
      },
    });
    trial.onClose(() => {
      driver.stop();
    });
    driver.start();
    return { trial, driver, key, api, pin: kept };
  } catch (error) {
    await trial.closeSettled("start-failed").catch(() => {});
    if (error instanceof AlreadyActive) return null;
    throw error;
  }
}

/** 照合が済んだ D2 の、A/B を開く側。この先は QR と同じ pollJoining で進める。 */
export function sasRecipient(
  rt: Runtime,
  joining: SasJoining,
  outcome: Extract<SasOutcome, { ok: true }>,
): RecipientEnrollment {
  const { trial } = joining;
  const attempt = RecipientEnrollment.fromSas(
    rt.wasm,
    trial.writer(),
    joining.api,
    joining.key,
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- D2 の finish は SasRecipient を返す
    outcome.handle as SasRecipient,
    {
      until: outcome.enrollment,
      guard: () => trial.guard(),
      guardTransport: (client, timely) => guardedApi(client, trial, timely),
      ...(joining.pin === undefined ? {} : { pin: joining.pin }),
    },
  );
  trial.onClose(() => {
    attempt.free();
  });
  return attempt;
}

/**
 * D2 の切替・取消・時間切れ。まず世代を閉じ（送受信と表示が止まる）、ロックを持ったまま自鍵の状態を
 * 照会して放棄した pending の登録を取り消し、閉じたことを確かめてからロックを手放す。
 * 保持中の A は残す（設計 4.5.3）。所有権（試行）がなければ、書き込める立場にないので何もしない。
 */
export async function abandonJoining(
  rt: Runtime,
  trial: Trial | undefined,
  key: DeviceKey,
  reason: string,
): Promise<void> {
  if (trial === undefined) return;
  await trial.close(reason, () => settleRecipient(rt, trial, key));
}

/**
 * 片付け（所有者の権限で行う）。書き込みはリースだけを、通信は所有の終わりまでを条件にする。
 * 片付けが上限を超えて続いても、ロックを手放したあとには何も書かず、何も送らない。
 */
async function settleRecipient(rt: Runtime, trial: Trial, key: DeviceKey): Promise<void> {
  const api = trial.ownerApi(apiFor(rt, key));
  try {
    const state = await restartPairingState(rt.wasm, trial.ownerWriter(), api, key, true);
    if (state.status !== "pairing") return;
    await assertNoStrays(api, state.pin);
  } catch (error) {
    // サーバがまだこの鍵を知らなければ、片付ける登録もない。
    if (!(error instanceof ApiFailure && ["unauthorized", "forbidden"].includes(error.code))) {
      throw error;
    }
  }
}

/**
 * 保持した A が失効したとき（設計 4.5.3）: 試行を閉じて未完の B を片付け、失効した pin を外す。
 * 端末の鍵そのものが失効していれば、新しい鍵を作って現行にする（新規 A/B から始められる）。
 * いずれも所有者の権限で、ロックを持っている間だけ行う。
 */
export async function releaseRetained(
  rt: Runtime,
  trial: Trial | undefined,
  key: DeviceKey,
): Promise<void> {
  if (trial === undefined) return;
  await trial.close("retained-lost", async () => {
    await settleRecipient(rt, trial, key).catch(() => {});
    const owner = trial.ownerWriter();
    await clearPairingIdentity(owner, rt.origin, key.publicKey);
    const api = trial.ownerApi(apiFor(rt, key));
    const revoked = await devices(api).then(
      () => false,
      (error: unknown) => error instanceof ApiFailure && error.code === "forbidden",
    );
    if (revoked) await rememberDevice(owner, rt.wasm.DeviceKey.generate());
  });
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
  /** 追加した相手の端末の鍵。 */
  recipientKey: string;
  /**
   * 新鮮な一覧で、対象の端末が有効で、この追加が期待する A/B の組がすべて有効かを確かめる。
   * 画面は、これが true になってから「追加されました」と出す。
   */
  confirmed(): Promise<boolean>;
  /** 相手が有効になったあとの後片付け。試行の所有権も手放す。 */
  finish(): Promise<void>;
  /** 途中で手放すとき（時間切れ・取消・離脱）。世代を閉じ、ロックの中で既知の登録を取り消す。 */
  close(reason: string): Promise<void>;
}

/** QR の招待で追加する（D1）。復旧キットは従来どおり。 */
export async function addDevice(
  account: Account,
  inviteUri: string,
  name: string,
  kind: DeviceKind,
  lifetime?: AbortSignal,
): Promise<AddedDevice> {
  const { rt, api, key, accountId, identity } = account;
  if (kind === "recovery_kit") return addRecoveryKit(account, inviteUri, name, kind);
  const source = storedSource(rt.wasm, rt.db, key, accountId, identity.anchor);
  // 招待の検査を先に済ませる（検査に失敗する間は排他ロックも取らない）。
  const invite = pairingInvite(inviteUri, api.origin);
  const trial = await Trial.acquire(trialEnv(rt, api.origin), "d1", key.publicKey);
  // 開始の POST が答えないまま画面が尽きても、待ちに上限をつけて閉じ、ロックを手放す。
  let offering: Promise<OfferResult> | undefined;
  trial.setCleanup(
    settleCleanup(
      account,
      trial,
      () => invite.device_key,
      () => offering,
    ),
  );
  trial.bindLifetime(lifetime);
  try {
    await trial.begin("qr");
    offering = offerToRecipient(
      { wasm: rt.wasm, db: rt.db, api, source, trial },
      { target: inviteTarget(rt.wasm, key, invite), name },
    );
    const result = await offering;
    return added(account, trial, result, invite.device_key);
  } catch (error) {
    await closeWithCleanup(trial, "add-failed").catch(() => {});
    throw error;
  }
}

/**
 * 世代を閉じ、ロックを持ったまま、この K2 の既知の登録 ID を取り消してから手放す。
 * 片付けは `trial.setCleanup` に登録した `settleCleanup`。
 */
function closeWithCleanup(trial: Trial, reason: string): Promise<void> {
  return trial.closeSettled(reason);
}

/**
 * D1 の片付け。送信中の開始があれば、その結果（遅れて届くチケット）を記録してから、この K2 の
 * 既知の登録を取り消す。待つ時間には上限がある。間に合わなかった開始は結果不明として残り、
 * 次の開始が待つ（4.5.3）。通信は所有の終わりまで、書き込みはリースの間だけ。
 */
function settleCleanup(
  account: Account,
  trial: Trial,
  recipientKey: () => string | undefined,
  inflight: () => Promise<unknown> | undefined,
): () => Promise<void> {
  return async () => {
    const pending = inflight();
    if (pending !== undefined) {
      await Promise.race([pending.catch(() => {}), sleep(trial.inflightWaitMs)]);
    }
    const k2 = recipientKey();
    if (k2 !== undefined) {
      await settleStarts(
        { api: trial.ownerApi(account.api), owner: trial.ownerWriter() },
        k2,
      ).catch(() => {});
    }
  };
}

function added(
  account: Account,
  trial: Trial,
  result: OfferResult,
  recipientKey: string,
): AddedDevice {
  return {
    recipientKey,
    async confirmed() {
      const list = await devices(account.api);
      const device = list.devices.find((entry) => entry.device_key === result.recipientKey);
      if (device?.state !== "active") return false;
      const active = new Set(
        device.pairs.filter((pair) => pair.state === "active").map((pair) => pair.pair_id),
      );
      const purposes = new Set(
        device.pairs.filter((pair) => pair.state === "active").map((pair) => pair.purpose),
      );
      return (
        purposes.has("user") &&
        purposes.has("signer") &&
        result.expectedPairIds.every((id) => active.has(id))
      );
    },
    async finish() {
      try {
        if (result.kind === "started") await result.finish();
      } finally {
        await trial.close("done");
      }
    },
    close: (reason) => closeWithCleanup(trial, reason),
  };
}

export interface SasAdding {
  trial: Trial;
  driver: SasDriver;
  /** 照合が成立したあとの、相手の端末の鍵。 */
  recipientKey?: string;
  /** 登録の開始が進行中ならその Promise（閉じるときに結果を待ってから片付ける）。 */
  offering?: Promise<unknown>;
}

/** 「絵文字で照合する」（D1）。入力した sid の記録と試行枠の消費が、通信より先。 */
export async function startSasAdding(
  account: Account,
  sid: string,
  onView: (view: SasView) => void,
  lifetime?: AbortSignal,
): Promise<SasAdding> {
  const { rt, api, key, accountId } = account;
  const trial = await Trial.acquire(trialEnv(rt, api.origin), "d1", key.publicKey);
  const adding: { current?: SasAdding } = {};
  trial.setCleanup(
    settleCleanup(
      account,
      trial,
      () => adding.current?.recipientKey,
      () => adding.current?.offering,
    ),
  );
  trial.bindLifetime(lifetime);
  const driver = await joinSourceSas({ wasm: rt.wasm, api, key, trial, onView }, sid, accountId);
  trial.onClose(() => {
    driver.stop();
  });
  driver.start();
  adding.current = { trial, driver };
  return adding.current;
}

/** 照合が成立した相手に A/B（または B だけ）を始める。固定された K2・account_id にだけ封をする。 */
export async function addAfterSas(
  account: Account,
  adding: SasAdding,
  outcome: Extract<SasOutcome, { ok: true }>,
  name: string,
): Promise<AddedDevice> {
  const { rt, api, key, accountId, identity } = account;
  const source = storedSource(rt.wasm, rt.db, key, accountId, identity.anchor);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- D1 の finish は SasSource を返す
  const handle = outcome.handle as SasSource;
  adding.recipientKey = handle.recipientKey;
  // 使い終えた（または閉じた）試行のハンドルは解放する。
  adding.trial.onClose(() => {
    handle.free();
  });
  const offering = offerToRecipient(
    { wasm: rt.wasm, db: rt.db, api, source, trial: adding.trial },
    { target: sasTarget(handle), name, until: outcome.enrollment },
  );
  adding.offering = offering;
  const result = await offering;
  return added(account, adding.trial, result, handle.recipientKey);
}

/** 照合中・登録中の取消。世代を閉じ、既知の登録を取り消してからロックを手放す。 */
export function closeAdding(_account: Account, adding: SasAdding, reason: string): Promise<void> {
  return closeWithCleanup(adding.trial, reason);
}

/** 保存済みの識別（A の pin）。画面が B のやり直しを案内するのに使う。 */
export function retainedIdentity(
  rt: Runtime,
  key: DeviceKey,
): Promise<PairingIdentity | undefined> {
  return loadPairingIdentity(rt.db, rt.origin, key.publicKey);
}
