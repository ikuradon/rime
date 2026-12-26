// oxlint-disable import/max-dependencies -- Both browser entry points share key selection and the registration lease.
import {
  cancelRegistration,
  type RegistrationCancellationResult,
} from "../account/cancel-registration.ts";
import { cancelQrJoin, selectRecipient, cleanupRecipient } from "./qr-recipient.ts";
import type { DeviceKind } from "@rime/api-types";
import { addQrDevice } from "./qr-offer.ts";
import { addKit } from "./kit-offer.ts";
import {
  registrationClient,
  openCurrentDevice,
  RecipientEnrollment,
  rememberDevice,
  unavailableRevocation,
  type DeviceKey,
} from "../account/index.ts";
import {
  acquireRegistration,
  checkRegistration,
  currentDevicePublicKey,
  loadRecipientReservation,
  type RecipientReservation,
  type RegistrationLease,
} from "../storage/index.ts";
import { startRegistration } from "./not-started.ts";
import { openAccount, type Account } from "./account-flow.ts";
import { apiFor, type Runtime } from "./runtime.ts";
import { checkSavedDeviceRevocation, SelfRevoked } from "./self-revocation.ts";
import type { ApiClient } from "../api/index.ts";

// ---- 新しい端末として加わる（D2） ----

export interface Joining {
  attempt: RecipientEnrollment;
  invite: string;
  inviteUntil: number;
  reservation: RecipientReservation | null;
  retryingSigner?: true;
}

/**
 * A resumed key is checked before the registration lock, so another holder cannot delay its revocation.
 * Without a key argument, the reserved join key of this origin is the one being resumed.
 * Returns the checked key; throws SelfRevoked only when the revocation was confirmed and applied.
 */
async function checkResumedRevocation(
  rt: Runtime,
  key: DeviceKey | undefined,
  signal: AbortSignal | undefined,
): Promise<string | null> {
  const resumed =
    key?.publicKey ??
    (await loadRecipientReservation(rt.db, rt.origin).then(
      (reserved) => (reserved?.kind === "join" ? reserved.key : null),
      () => null,
    ));
  if (
    resumed !== null &&
    (await checkSavedDeviceRevocation(rt, resumed, signal).catch(() => false))
  )
    throw new SelfRevoked();
  return resumed;
}

/** 招待（rime-pair:…）を作る。すでにアカウントに入っていれば null。 */
export function startJoining(
  rt: Runtime,
  key?: DeviceKey,
  signal?: AbortSignal,
): Promise<Joining | null> {
  return startBrowserJoining(
    rt,
    async ({ api, key: device, lease, resuming }) => {
      const { server_time: serverTime } = await api.server();
      const retained = await selectRecipient(rt, api, device, resuming, lease, serverTime);
      return retained === null
        ? null
        : new RecipientEnrollment(rt.wasm, lease.writer, api, device, "browser", retained);
    },
    key,
    signal,
  );
}

interface JoinSelection {
  api: ApiClient;
  key: DeviceKey;
  lease: RegistrationLease;
  resuming: boolean;
}

/** Select the recipient session under the same lease used for both modes' enrollment. */
// oxlint-disable-next-line eslint/max-lines-per-function -- Key selection and registration share the lease.
export async function startBrowserJoining(
  rt: Runtime,
  select: (setup: JoinSelection) => Promise<RecipientEnrollment | null>,
  key?: DeviceKey,
  signal?: AbortSignal,
  mode?: "sas",
): Promise<Joining | null> {
  const resumed = mode === "sas" ? null : await checkResumedRevocation(rt, key, signal);
  let receiving = false;
  let checking = false;
  const lease = await startRegistration(rt.db, {
    kind: "join",
    origin: rt.origin,
    ...(key === undefined ? { resumeReserved: true } : { expected: key.publicKey }),
    ...(signal === undefined ? {} : { signal }),
    ...(mode === undefined ? {} : { mode }),
    async cleanupQr(writer) {
      if (!receiving && !checking) return;
      await cleanupRecipient(rt, writer, receiving, attempt?.closedQrUser());
    },
  });
  let deviceKey = key;
  let attempt: RecipientEnrollment | null = null;
  try {
    const current = await currentDevicePublicKey(lease.writer);
    lease.signal.throwIfAborted();
    deviceKey ??=
      current === null
        ? rt.wasm.DeviceKey.generate()
        : await openCurrentDevice(rt.wasm, lease.writer);
    if (current === null) await rememberDevice(lease.writer, deviceKey);
    else if (
      mode !== "sas" &&
      current !== resumed &&
      (await checkSavedDeviceRevocation(rt, current, signal).catch(() => false))
    )
      throw new SelfRevoked();
    const api = registrationClient(apiFor(rt, deviceKey).interruptOnAbort(), lease.writer);
    const reservation = await loadRecipientReservation(lease.writer, rt.origin);
    checking = current !== null;
    attempt = await select({ api, key: deviceKey, lease, resuming: current !== null });
    checking = false;
    if (attempt === null) {
      await lease.end();
      if (key === undefined) deviceKey.free();
      return null;
    }
    await checkRegistration(lease.writer);
    receiving = true;
    attempt.trackQr(lease.writer, () => {
      receiving = false;
    });
    attempt.retainLease(lease);
    return {
      attempt,
      invite: mode === "sas" ? "" : attempt.invite(),
      inviteUntil: attempt.inviteUntil,
      reservation,
      ...(attempt.retainedUserPair() !== undefined && { retryingSigner: true }),
    };
  } catch (error) {
    attempt?.free();
    if (key === undefined) deviceKey?.free();
    await lease.end().catch(() => {});
    throw error;
  }
}

/**
 * 初めての鍵はサーバがまだ知らないので、そのまま始める。再開のときは、途中まで進んだ状態
 * （すでに有効、または一部だけ確定）を調べてから始める。サーバが鍵をまだ知らなければ最初から。
 */
/** 既存の端末が追加を終えたか確かめる。まだなら null（呼び出し側が間をおいて繰り返す）。 */
export async function pollJoining(
  rt: Runtime,
  attempt: RecipientEnrollment,
  signal?: AbortSignal,
): Promise<{ account: Account; persistent: boolean } | null> {
  try {
    const identity = await attempt.finishBrowser(navigator.storage, true);
    return {
      account: await openAccount(rt, attempt.key, identity.accountId),
      persistent: identity.persistent,
    };
  } catch (error) {
    // 既存の端末がまだ追加を始めていない間は、サーバがこの鍵を知らない（unauthorized/forbidden）。
    // 待っている状態なので、エラーにしない。
    if (unavailableRevocation(error)) {
      if (await checkSavedDeviceRevocation(rt, attempt.key.publicKey, signal).catch(() => false)) {
        await attempt.releaseLease();
        throw new SelfRevoked();
      }
      return null;
    }
    throw error;
  }
}

/** Close the saved recipient procedure before permitting a different registration. */
export async function cancelJoining(
  rt: Runtime,
  expected: string,
  signal?: AbortSignal,
  kind: RecipientReservation["kind"] = "join",
): Promise<RegistrationCancellationResult> {
  const lease = await acquireRegistration(rt.db, {
    kind,
    origin: rt.origin,
    expected,
    ...(signal === undefined ? {} : { signal }),
  });
  try {
    const key = await openCurrentDevice(rt.wasm, lease.writer);
    try {
      const api = registrationClient(apiFor(rt, key), lease.writer);
      return await (kind === "join"
        ? cancelQrJoin(rt, lease.writer, api.interruptOnAbort(), expected)
        : cancelRegistration(lease.writer, api));
    } finally {
      key.free();
    }
  } finally {
    await lease.end();
  }
}
export function addDevice(
  account: Account,
  inviteUri: string,
  name: string,
  kind: DeviceKind,
  signal?: AbortSignal,
): ReturnType<typeof addQrDevice> {
  return kind === "recovery_kit"
    ? addKit(account, inviteUri, name, signal)
    : addQrDevice(account, inviteUri, name, signal);
}
