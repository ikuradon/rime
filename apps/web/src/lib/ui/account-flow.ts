import type { DeviceList, TransferInfo } from "@rime/api-types";
import {
  accountReady,
  createAccount,
  devices,
  InitialEnrollment,
  openCurrentDevice,
  rememberDevice,
  transferStatus,
  completeTransfer,
  transfers,
  type ActivePair,
  type DeviceKey,
} from "../account/index.ts";
import { ApiFailure, opId, type ApiClient } from "../api/index.ts";
import {
  accountOfDeviceKey,
  bindDeviceKeyToAccount,
  loadCurrentDeviceKey,
  loadPairingIdentity,
  savePairingIdentity,
  type PairingIdentity,
} from "../storage/index.ts";
import { openPermissionLog, type PermissionLog } from "../sync/index.ts";
import { apiFor, type Runtime } from "./runtime.ts";

/** 準備ができた端末。画面はこれを通して lib を呼ぶ。 */
export interface Account {
  rt: Runtime;
  key: DeviceKey;
  api: ApiClient;
  accountId: string;
  identity: PairingIdentity;
  log: PermissionLog;
}

export type Boot =
  | { kind: "none" }
  /** 端末鍵はあるがアカウントに入っていない（別の端末からの追加の途中）。 */
  | { kind: "joining"; key: DeviceKey }
  /** 登録が途中で止まった。 */
  | { kind: "registering"; key: DeviceKey; saved: SavedRegistration }
  | { kind: "revoked" }
  | { kind: "ready"; account: Account; list: DeviceList };

// 登録の再開に要る操作 ID と入力。秘密ではない（nsec と持ち分は保存しない）。
export interface SavedRegistration {
  v: 1;
  kind: "dkg" | "import";
  name: string;
  invite: string | null;
  ops: { account: string; user: string; signer: string };
}

const REGISTRATION_KEY = "rime.registration";

function readSaved(): SavedRegistration | undefined {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(REGISTRATION_KEY) ?? "null");
    if (
      value !== null &&
      typeof value === "object" &&
      "v" in value &&
      value.v === 1 &&
      "ops" in value &&
      "kind" in value &&
      "name" in value
    ) {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- 自分で書いた形を検査済み
      return value as SavedRegistration;
    }
  } catch {
    // 壊れた記録は無いものとして扱う
  }
  return undefined;
}

function writeSaved(saved: SavedRegistration): void {
  localStorage.setItem(REGISTRATION_KEY, JSON.stringify(saved));
}

function clearSaved(): void {
  localStorage.removeItem(REGISTRATION_KEY);
}

function revokedFailure(error: unknown): boolean {
  return error instanceof ApiFailure && ["forbidden", "unauthorized"].includes(error.code);
}

export function openAccount(
  rt: Runtime,
  key: DeviceKey,
  accountId: string,
  identity: PairingIdentity,
): Account {
  const api = apiFor(rt, key);
  const log = openPermissionLog({
    wasm: rt.wasm,
    accountId,
    key,
    db: rt.db,
    anchor: identity.anchor,
    api,
  });
  return { rt, key, api, accountId, identity, log };
}

/** 起動時に、この端末がどの段階かを調べる。 */
export async function boot(rt: Runtime): Promise<Boot> {
  const stored = await loadCurrentDeviceKey(rt.db);
  if (stored === null) return { kind: "none" };
  stored.bytes.fill(0);
  const key = await openCurrentDevice(rt.wasm, rt.db);
  const saved = readSaved();
  if (saved !== undefined) return { kind: "registering", key, saved };
  const accountId = await accountOfDeviceKey(rt.db, key.publicKey);
  const identity = await loadPairingIdentity(rt.db, rt.origin, key.publicKey);
  if (accountId === null || identity === undefined) return { kind: "joining", key };
  const account = openAccount(rt, key, accountId, identity);
  try {
    const list = await devices(account.api);
    const self = list.devices.find((device) => device.device_key === key.publicKey);
    if (self?.state !== "active") return { kind: "joining", key };
    return { kind: "ready", account, list };
  } catch (error) {
    if (revokedFailure(error)) return { kind: "revoked" };
    throw error;
  }
}

export interface RegistrationInput {
  kind: "dkg" | "import";
  name: string;
  invite?: string;
}

/** 登録の流れ。失敗してもこの実体を持ち続け、run() を呼び直せば続きから進む（B のやり直しも同じ）。 */
export class Registration {
  /** 次にやること。画面の進行表示に使う。 */
  step: "account" | "user" | "signer" | "finish" = "account";
  private accountId: string | null = null;
  private user: InitialEnrollment | undefined;
  private signer: InitialEnrollment | undefined;
  private userPair: ActivePair | undefined;
  private signerPair: ActivePair | undefined;
  private readonly api: ApiClient;

  private constructor(
    private readonly rt: Runtime,
    private readonly key: DeviceKey,
    private readonly saved: SavedRegistration,
  ) {
    this.api = apiFor(rt, key);
  }

  static async start(rt: Runtime, input: RegistrationInput): Promise<Registration> {
    const key = rt.wasm.DeviceKey.generate();
    const saved: SavedRegistration = {
      v: 1,
      kind: input.kind,
      name: input.name,
      invite: input.invite ?? null,
      ops: { account: opId(), user: opId(), signer: opId() },
    };
    writeSaved(saved);
    // アカウントの作成より前に端末鍵を保存する（再読み込みで失わない）。
    await rememberDevice(rt.db, key);
    return new Registration(rt, key, saved);
  }

  static resume(rt: Runtime, key: DeviceKey, saved: SavedRegistration): Registration {
    return new Registration(rt, key, saved);
  }

  get kind(): "dkg" | "import" {
    return this.saved.kind;
  }

  get enrollmentId(): string | undefined {
    return this.user?.enrollmentId;
  }

  /** 次の段階まで進める。nsec は取り込みの A のときだけ、渡した場面でだけ使う。 */
  async run(nsec?: string): Promise<{ account: Account; persistent: boolean }> {
    const accountId = await this.ensureAccount();
    await this.activate(accountId, "user", nsec);
    await this.activate(accountId, "signer");
    this.step = "finish";
    const persistent = await accountReady(this.api, accountId, navigator.storage);
    const identity = await this.save(accountId);
    clearSaved();
    return { account: openAccount(this.rt, this.key, accountId, identity), persistent };
  }

  private async ensureAccount(): Promise<string> {
    if (this.accountId !== null) return this.accountId;
    const { db } = this.rt;
    await this.api.server();
    const known = await accountOfDeviceKey(db, this.key.publicKey);
    const accountId =
      known ??
      (await createAccount(
        db,
        this.api,
        this.key,
        this.saved.ops.account,
        this.saved.name,
        this.saved.invite ?? undefined,
      ));
    await bindDeviceKeyToAccount(db, this.key.publicKey, accountId);
    this.accountId = accountId;
    return accountId;
  }

  private async activate(
    accountId: string,
    purpose: "user" | "signer",
    nsec?: string,
  ): Promise<void> {
    if ((purpose === "user" ? this.userPair : this.signerPair) !== undefined) return;
    this.step = purpose;
    const { wasm, db } = this.rt;
    const { ops, kind } = this.saved;
    if (purpose === "user") {
      this.user ??= new InitialEnrollment(wasm, db, this.api, accountId, "user", ops.user, kind);
      this.userPair = await this.user.activate(nsec);
      this.user.free();
    } else {
      this.signer ??= new InitialEnrollment(wasm, db, this.api, accountId, "signer", ops.signer);
      this.signerPair = await this.signer.activate();
      this.signer.free();
    }
  }

  /** 権限ログの起点（信頼の起点）と組の ID を、再起動のあとも読めるように残す。 */
  private async save(accountId: string): Promise<PairingIdentity> {
    if (this.userPair === undefined || this.signerPair === undefined)
      throw new ApiFailure("invalid_request");
    const anchor = this.rt.wasm.TrustAnchor.first(accountId, this.key.publicKey);
    try {
      const identity: PairingIdentity = {
        accountId,
        senderKey: this.key.publicKey,
        anchor: anchor.toBytes(),
        user: { enrollmentId: this.user?.enrollmentId ?? "", ...this.userPair },
        signer: { enrollmentId: this.signer?.enrollmentId ?? "", ...this.signerPair },
      };
      await savePairingIdentity(this.rt.db, this.rt.origin, this.key.publicKey, identity);
      return identity;
    } finally {
      anchor.free();
    }
  }

  /** 取り込みの鍵が別のアカウントにあるとき、所有者の移管を申請する。 */
  async requestTakeover(): Promise<TransferInfo> {
    if (this.user === undefined) throw new ApiFailure("invalid_request");
    return (await this.user.requestTakeover()).transfer;
  }

  /** 移管の状態を確かめ、確定を催促する。completed なら run() で続ける。 */
  async checkTransfer(): Promise<TransferInfo> {
    const id = this.user?.enrollmentId;
    if (id === undefined) throw new ApiFailure("invalid_request");
    await transferStatus(this.api, id);
    return completeTransfer(this.api, id);
  }

  async abandon(): Promise<void> {
    await this.user?.abandon();
    await this.signer?.abandon();
    clearSaved();
  }

  free(): void {
    this.user?.free();
    this.signer?.free();
  }
}

/** 取り込みの途中の移管を、登録とは別に（再読み込み後に）確かめるための一覧。 */
export { transfers };

/** 登録の再開を諦めて記録を消す（サーバ側の未完了の登録は期限で消える）。 */
export function forgetRegistration(): void {
  clearSaved();
}
