import type { DeviceKind } from "@rime/api-types";
import {
  finishReshare,
  offerDevice,
  RecipientEnrollment,
  rememberDevice,
  reshareOperation,
  storedSource,
  type DeviceKey,
} from "../account/index.ts";
import { ApiFailure, type ApiClient } from "../api/index.ts";
import { openAccount, type Account } from "./account-flow.ts";
import { apiFor, type Runtime } from "./runtime.ts";

// ---- 新しい端末として加わる（D2） ----

export interface Joining {
  attempt: RecipientEnrollment;
  invite: string;
  inviteUntil: number;
}

/** 招待（rime-pair:…）を作る。すでにアカウントに入っていれば null。 */
export async function startJoining(rt: Runtime, key?: DeviceKey): Promise<Joining | null> {
  const deviceKey = key ?? rt.wasm.DeviceKey.generate();
  if (key === undefined) await rememberDevice(rt.db, deviceKey);
  const api = apiFor(rt, deviceKey);
  await api.server();
  const attempt = await newAttempt(rt, api, deviceKey, key !== undefined);
  if (attempt === null) return null;
  return { attempt, invite: attempt.invite(), inviteUntil: attempt.inviteUntil };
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
): Promise<RecipientEnrollment | null> {
  const fresh = (): RecipientEnrollment =>
    new RecipientEnrollment(rt.wasm, rt.db, api, key, "browser");
  if (!resuming) return fresh();
  try {
    const state = await RecipientEnrollment.restartSigner(rt.wasm, rt.db, api, key, true);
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

export async function addDevice(
  account: Account,
  inviteUri: string,
  name: string,
  kind: DeviceKind,
): Promise<{ finish(): Promise<void> }> {
  const { rt, api, key, accountId, identity } = account;
  const source = storedSource(rt.wasm, rt.db, key, accountId, identity.anchor);
  const operations = { user: reshareOperation(), signer: reshareOperation() };
  const pairs = await offerDevice(rt.wasm, rt.db, api, source, inviteUri, name, kind, operations);
  return {
    async finish() {
      await finishReshare(rt.db, api, pairs.user.enrollmentId, operations.user);
      await finishReshare(rt.db, api, pairs.signer.enrollmentId, operations.signer);
    },
  };
}
