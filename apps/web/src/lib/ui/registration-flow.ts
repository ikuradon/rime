import type { TransferInfo } from "@rime/api-types";
import {
  accountReady,
  cancelEnrollment,
  completeTransfer,
  createAccount,
  devices,
  InitialEnrollment,
  rememberDevice,
  transferStatus,
  type DeviceKey,
} from "../account/index.ts";
import { ApiFailure, opId, type ApiClient } from "../api/index.ts";
import {
  accountOfDeviceKey,
  bindDeviceKeyToAccount,
  savePairingIdentity,
  standaloneWriter,
  type PairingIdentity,
  type Writer,
} from "../storage/index.ts";
import { openAccount, type Account, type SavedRegistration } from "./account-flow.ts";
import { apiFor, type Runtime } from "./runtime.ts";

const REGISTRATION_KEY = "rime.registration";

/** 最初のアカウントの作成は端末の追加の試行ではない（排他ロックも世代も持たない）。 */
function accountWriter(rt: Runtime): Writer {
  return standaloneWriter(rt.db, "account-creation");
}

function writeSaved(saved: SavedRegistration): void {
  localStorage.setItem(REGISTRATION_KEY, JSON.stringify(saved));
}

function clearSaved(): void {
  localStorage.removeItem(REGISTRATION_KEY);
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
  private readonly done = { user: false, signer: false };
  private readonly api: ApiClient;
  /** 再読み込み後の新しい実体か。DKG の途中の状態は失われているので、用途ごとに状態を見分けてから始める。 */
  private readonly reloaded: Set<"user" | "signer">;

  private constructor(
    private readonly rt: Runtime,
    private readonly key: DeviceKey,
    private readonly saved: SavedRegistration,
    reloaded: boolean,
  ) {
    this.api = apiFor(rt, key);
    this.reloaded = new Set(reloaded ? ["user", "signer"] : []);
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
    await rememberDevice(accountWriter(rt), key);
    return new Registration(rt, key, saved, false);
  }

  static resume(rt: Runtime, key: DeviceKey, saved: SavedRegistration): Registration {
    return new Registration(rt, key, saved, true);
  }

  get kind(): "dkg" | "import" {
    return this.saved.kind;
  }

  get enrollmentId(): string | undefined {
    return this.user?.enrollmentId ?? this.saved.transfer?.enrollmentId;
  }

  /** 保存した移管の申請がある（再読み込み後に状態を取り直す）。 */
  get transferRequested(): boolean {
    return this.saved.transfer !== undefined;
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
    const writer = accountWriter(this.rt);
    await this.api.server();
    const known = await accountOfDeviceKey(db, this.key.publicKey);
    const accountId =
      known ??
      (await createAccount(
        writer,
        this.api,
        this.key,
        this.saved.ops.account,
        this.saved.name,
        this.saved.invite ?? undefined,
      ));
    await bindDeviceKeyToAccount(writer, this.key.publicKey, accountId);
    this.accountId = accountId;
    return accountId;
  }

  private async activate(
    accountId: string,
    purpose: "user" | "signer",
    nsec?: string,
  ): Promise<void> {
    if (this.done[purpose]) return;
    this.step = purpose;
    // 同じ画面での再試行は、作成済みの実体（ラウンドの操作 ID と DKG の状態を持つ）をそのまま使う。
    // 再読み込み後の最初の一回だけ、サーバの状態を照合する。照合が一時的に失敗しても消費しない。
    let enrollment = purpose === "user" ? this.user : this.signer;
    if (enrollment === undefined && this.reloaded.has(purpose)) {
      if (await this.reconcile(accountId, purpose)) {
        this.reloaded.delete(purpose);
        this.done[purpose] = true;
        return;
      }
      this.reloaded.delete(purpose);
    }
    if (enrollment === undefined) {
      const { wasm } = this.rt;
      const { ops, kind } = this.saved;
      enrollment = new InitialEnrollment(
        wasm,
        accountWriter(this.rt),
        this.api,
        accountId,
        purpose,
        ops[purpose],
        purpose === "user" ? kind : "dkg",
      );
      if (purpose === "user") this.user = enrollment;
      else this.signer = enrollment;
    }
    // 始めた時点で登録の ID を保存する。再読み込みのあと、この ID で状態を取り直す。
    this.remember(purpose, (await enrollment.begin()).enrollment_id);
    await enrollment.activate(purpose === "user" ? nsec : undefined);
    enrollment.free();
    this.done[purpose] = true;
  }

  private remember(purpose: "user" | "signer", id: string): void {
    this.saved.enrollments = { ...this.saved.enrollments, [purpose]: id };
    writeSaved(this.saved);
  }

  /**
   * 再読み込みのあと、その用途をどこまで進めたかを、保存した登録の ID とサーバの状態から見分ける。
   * サーバは有効な登録の取り消しを conflict で断り、未完了の登録は取り消すので、取り消しの結果が判定になる。
   * - conflict: すでに有効。やり直さない（true）。
   * - 取り消せた・すでに閉じていた: DKG の途中の状態は失われたので、新しい操作 ID でやり直す。
   * - 移管の確定待ちは取り消さない（状態の確認に戻す）。
   */
  private async reconcile(accountId: string, purpose: "user" | "signer"): Promise<boolean> {
    const { wasm } = this.rt;
    const probe = new InitialEnrollment(
      wasm,
      accountWriter(this.rt),
      this.api,
      accountId,
      purpose,
      this.saved.ops[purpose],
      purpose === "user" ? this.saved.kind : "dkg",
    );
    try {
      const id = this.saved.enrollments?.[purpose] ?? (await probe.resume())?.enrollment_id;
      if (id === undefined) return false;
      if (purpose === "user" && this.saved.transfer !== undefined) {
        const state = await transferStatus(this.api, this.saved.transfer.enrollmentId);
        if (state.state === "pending") throw new ApiFailure("conflict");
      }
      try {
        await cancelEnrollment(this.api, id);
      } catch (error) {
        if (error instanceof ApiFailure && error.code === "conflict") return true;
        if (
          !(error instanceof ApiFailure && ["enrollment_closed", "not_found"].includes(error.code))
        )
          throw error;
      }
      await probe.abandon();
      this.saved.ops[purpose] = opId();
      this.saved.enrollments = { ...this.saved.enrollments, [purpose]: undefined };
      writeSaved(this.saved);
      return false;
    } finally {
      probe.free();
    }
  }

  /** 権限ログの起点（信頼の起点）と組の ID を、再起動のあとも読めるように残す。 */
  private async save(accountId: string): Promise<PairingIdentity> {
    // 端末が有効になったので、組の ID と A・B の公開鍵は一覧から読める。
    const list = await devices(this.api);
    const self = list.devices.find((device) => device.device_key === this.key.publicKey);
    const pair = (purpose: "user" | "signer") => {
      const active = self?.pairs.find(
        (entry) => entry.purpose === purpose && entry.state === "active",
      );
      if (active === undefined) throw new ApiFailure("invalid_response");
      return {
        enrollmentId: this.saved.enrollments?.[purpose] ?? active.pair_id,
        pairId: active.pair_id,
        groupKey: purpose === "user" ? list.user_key : list.signer_key,
      };
    };
    const anchor = this.rt.wasm.TrustAnchor.first(accountId, this.key.publicKey);
    try {
      const identity: PairingIdentity = {
        accountId,
        senderKey: this.key.publicKey,
        anchor: anchor.toBytes(),
        user: pair("user"),
        signer: pair("signer"),
      };
      await savePairingIdentity(
        accountWriter(this.rt),
        this.rt.origin,
        this.key.publicKey,
        identity,
      );
      return identity;
    } finally {
      anchor.free();
    }
  }

  /** 取り込みの鍵が別のアカウントにあるとき、所有者の移管を申請する。 */
  async requestTakeover(): Promise<TransferInfo> {
    if (this.user === undefined) throw new ApiFailure("invalid_request");
    const ticket = await this.user.requestTakeover();
    this.saved.transfer = { enrollmentId: ticket.enrollment_id };
    writeSaved(this.saved);
    return ticket.transfer;
  }

  /** 移管の状態を確かめ、確定を催促する。completed なら run() で続ける。 */
  async checkTransfer(): Promise<TransferInfo> {
    const id = this.user?.enrollmentId ?? this.saved.transfer?.enrollmentId;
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

/** 登録の再開を諦めて記録を消す（サーバ側の未完了の登録は期限で消える）。 */
export function forgetRegistration(): void {
  clearSaved();
}
