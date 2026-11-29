import { registrationClient } from "../account/writer-client.ts";
import {
  cancelRegistration,
  type RegistrationCancellationResult,
} from "../account/cancel-registration.ts";
import type { DeviceKind } from "@rime/api-types";
import {
  finishReshare,
  offerDevice,
  openCurrentDevice,
  RecipientEnrollment,
  rememberDevice,
  reshareOperation,
  storedSource,
  unavailableRevocation,
  type DeviceKey,
} from "../account/index.ts";
import {
  acquireRegistration,
  currentDevicePublicKey,
  loadRecipientReservation,
  observeCurrentPairing,
  type RecipientReservation,
  type RegistrationLease,
} from "../storage/index.ts";
import { ApiFailure, type ApiClient } from "../api/index.ts";
import { openAccount, type Account } from "./account-flow.ts";
import { apiFor, type Runtime } from "./runtime.ts";
import { checkSavedDeviceRevocation, SelfRevoked } from "./self-revocation.ts";

// ---- 新しい端末として加わる（D2） ----

export interface Joining {
  attempt: RecipientEnrollment;
  invite: string;
  inviteUntil: number;
  reservation: RecipientReservation | null;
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
export async function startJoining(
  rt: Runtime,
  key?: DeviceKey,
  signal?: AbortSignal,
): Promise<Joining | null> {
  const resumed = await checkResumedRevocation(rt, key, signal);
  const lease = await acquireRegistration(rt.db, {
    kind: "join",
    origin: rt.origin,
    ...(key === undefined ? { resumeReserved: true } : { expected: key.publicKey }),
    ...(signal === undefined ? {} : { signal }),
  });
  let deviceKey = key;
  try {
    const current = await currentDevicePublicKey(lease.writer);
    lease.signal.throwIfAborted();
    deviceKey ??=
      current === null
        ? rt.wasm.DeviceKey.generate()
        : await openCurrentDevice(rt.wasm, lease.writer);
    if (current === null) await rememberDevice(lease.writer, deviceKey);
    else if (
      current !== resumed &&
      (await checkSavedDeviceRevocation(rt, current, signal).catch(() => false))
    )
      throw new SelfRevoked();
    const api = registrationClient(apiFor(rt, deviceKey), lease.writer);
    await api.server();
    const reservation = await loadRecipientReservation(lease.writer, rt.origin);
    const attempt = await newAttempt(rt, api, deviceKey, current !== null, lease);
    if (attempt === null) {
      await lease.end();
      if (key === undefined) deviceKey.free();
      return null;
    }
    attempt.retainLease(lease);
    return { attempt, invite: attempt.invite(), inviteUntil: attempt.inviteUntil, reservation };
  } catch (error) {
    if (key === undefined) deviceKey?.free();
    await lease.end();
    throw error;
  }
}

/**
 * 初めての鍵はサーバがまだ知らないので、そのまま始める。再開のときは、途中まで進んだ状態
 * （すでに有効、または一部だけ確定）を調べてから始める。サーバが鍵をまだ知らなければ最初から。
 */
async function newAttempt(
  rt: Runtime,
  api: ApiClient,
  key: DeviceKey,
  resuming: boolean,
  lease: RegistrationLease,
): Promise<RecipientEnrollment | null> {
  const fresh = (): RecipientEnrollment =>
    new RecipientEnrollment(rt.wasm, lease.writer, api, key, "browser");
  if (!resuming) return fresh();
  try {
    const state = await RecipientEnrollment.restartSigner(rt.wasm, lease.writer, api, key, true);
    return state.status === "active" ? null : state.attempt;
  } catch (error) {
    if (error instanceof ApiFailure && ["unauthorized", "forbidden"].includes(error.code))
      return fresh();
    throw error;
  }
}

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
      return await cancelRegistration(
        lease.writer,
        registrationClient(apiFor(rt, key), lease.writer),
      );
    } finally {
      key.free();
    }
  } finally {
    await lease.end();
  }
}

// ---- 既存の端末から追加する（D1） ----

export async function addDevice(
  account: Account,
  inviteUri: string,
  name: string,
  kind: DeviceKind,
  signal?: AbortSignal,
): Promise<{ finish(): Promise<void> }> {
  const { rt, key, accountId } = account;
  const lease = await acquireRegistration(rt.db, {
    kind: "offer",
    origin: rt.origin,
    expected: key.publicKey,
    ...(signal === undefined ? {} : { signal }),
  });
  const api = registrationClient(account.api, lease.writer);
  try {
    const selected = await observeCurrentPairing(lease.writer, rt.origin, {
      key: key.publicKey,
      account: accountId,
    });
    const identity = selected?.identity;
    if (identity?.accountId !== accountId) throw new ApiFailure("storage_failed");
    const source = storedSource(rt.wasm, lease.writer, key, accountId, identity.anchor);
    const operations = { user: reshareOperation(), signer: reshareOperation() };
    const pairs = await offerDevice(
      rt.wasm,
      lease.writer,
      api,
      source,
      inviteUri,
      name,
      kind,
      operations,
    );
    return {
      async finish() {
        try {
          await finishReshare(lease.writer, api, pairs.user.enrollmentId, operations.user);
          await finishReshare(lease.writer, api, pairs.signer.enrollmentId, operations.signer);
        } finally {
          await lease.end();
        }
      },
    };
  } catch (error) {
    await lease.end();
    throw error;
  }
}
