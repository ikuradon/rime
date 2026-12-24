// oxlint-disable eslint/max-lines, import/max-dependencies -- The account registration owns its enrollment and lease states.
import { registrationClient } from "../account/writer-client.ts";
import {
  cancelRegistration,
  type RegistrationCancellationResult,
} from "../account/cancel-registration.ts";
import type { TransferInfo } from "@rime/api-types";
import {
  accountReady,
  cancelEnrollment,
  completeTransfer,
  createAccount,
  devices,
  InitialEnrollment,
  pendingEnrollments,
  rememberDevice,
  transferStatus,
  unavailableRevocation,
  type DeviceKey,
} from "../account/index.ts";
import { ApiFailure, opId, type ApiClient } from "../api/index.ts";
import {
  accountOfDeviceKey,
  completeRegistration,
  discardRejectedAccountOp,
  listOps,
  loadRegistrationProgress,
  saveRegistrationProgress,
  RegistrationProgressConflict,
  type RegistrationLease,
  savePairingIdentity,
  type PairingIdentity,
} from "../storage/index.ts";
import { startRegistration } from "./not-started.ts";
import {
  LEGACY_REGISTRATION,
  openAccount,
  type Account,
  type SavedRegistration,
} from "./account-flow.ts";
import { apiFor, type Runtime } from "./runtime.ts";

import { RegistrationUnverified } from "./registration-unverified.ts";
import { RegistrationInviteNeeded } from "./registration-invite-needed.ts";
import { checkSavedDeviceRevocation, SelfRevoked } from "./self-revocation.ts";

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
  private readonly baseApi: ApiClient;
  private lease: RegistrationLease | undefined;
  private resuming: boolean;

  private get api(): ApiClient {
    return this.lease === undefined
      ? this.baseApi
      : registrationClient(this.baseApi, this.lease.writer);
  }

  private get writer() {
    if (this.lease === undefined) throw new Error("registration is closed");
    this.lease.signal.throwIfAborted();
    return this.lease.writer;
  }
  /** 再読み込み後の新しい実体か。DKG の途中の状態は失われているので、用途ごとに状態を見分けてから始める。 */
  private readonly reloaded: Set<"user" | "signer">;

  private constructor(
    private readonly rt: Runtime,
    private readonly key: DeviceKey,
    private readonly saved: SavedRegistration,
    reloaded: boolean,
    private readonly signal?: AbortSignal,
    private initialInvite?: string,
  ) {
    this.baseApi = apiFor(rt, key);
    this.reloaded = new Set(reloaded ? ["user", "signer"] : []);
    this.resuming = reloaded;
  }

  static async start(
    rt: Runtime,
    input: RegistrationInput,
    signal?: AbortSignal,
  ): Promise<Registration> {
    const lease = await startRegistration(rt.db, {
      kind: "account",
      origin: rt.origin,
      expected: null,
      ...(signal === undefined ? {} : { signal }),
    });
    let key: DeviceKey | undefined;
    try {
      lease.signal.throwIfAborted();
      key = rt.wasm.DeviceKey.generate();
      const saved: SavedRegistration = {
        v: 1,
        kind: input.kind,
        name: input.name,
        ops: { account: opId(), user: opId(), signer: opId() },
      };
      await rememberDevice(lease.writer, key, saved);
      lease.signal.throwIfAborted();
      const registration = new Registration(rt, key, saved, false, signal, input.invite);
      registration.lease = lease;
      return registration;
    } catch (error) {
      key?.free();
      await lease.end();
      throw error;
    }
  }

  static resume(
    rt: Runtime,
    key: DeviceKey,
    saved: SavedRegistration,
    signal?: AbortSignal,
  ): Registration {
    return new Registration(rt, key, saved, true, signal);
  }

  private async enter(): Promise<void> {
    this.signal?.throwIfAborted();
    if (this.lease?.signal.aborted === true) {
      this.resetAttempts();
      await this.leave();
    }
    this.lease ??= await startRegistration(this.rt.db, {
      kind: "account",
      origin: this.rt.origin,
      expected: this.key.publicKey,
      ...(this.signal === undefined ? {} : { signal: this.signal }),
    });
  }

  private resetAttempts(): void {
    this.user?.free();
    this.signer?.free();
    this.user = undefined;
    this.signer = undefined;
    this.accountId = null;
    this.done.user = false;
    this.done.signer = false;
    this.reloaded.add("user");
    this.reloaded.add("signer");
  }

  private async leave(): Promise<void> {
    const lease = this.lease;
    this.lease = undefined;
    await lease?.end();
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
  async run(nsec?: string, invite?: string): Promise<{ account: Account; persistent: boolean }> {
    const resuming = this.resuming;
    this.resuming = true;
    // The saved key's own lookup runs before the registration lock: another holder must not delay it.
    if (resuming) await this.checkRevocation();
    try {
      await this.enter();
    } catch (error) {
      // A tombstone already applied by the SW refuses the ownership claim for this key.
      await this.checkRevocation();
      throw error;
    }
    try {
      return await this.finish(nsec, invite);
    } catch (error) {
      if (unavailableRevocation(error)) await this.checkRevocation();
      throw error;
    }
  }

  private async checkRevocation(): Promise<void> {
    if (
      !(await checkSavedDeviceRevocation(this.rt, this.key.publicKey, this.signal).catch(
        () => false,
      ))
    )
      return;
    this.resetAttempts();
    delete this.initialInvite;
    await this.leave();
    throw new SelfRevoked();
  }

  private async finish(
    nsec?: string,
    invite?: string,
  ): Promise<{ account: Account; persistent: boolean }> {
    const accountId = await this.ensureAccount(invite).catch(async (error: unknown) => {
      if (error instanceof RegistrationProgressConflict) {
        await this.leave();
        throw new RegistrationUnverified();
      }
      if (error instanceof RegistrationUnverified) await this.leave();
      throw error;
    });
    await this.activate(accountId, "user", nsec);
    await this.activate(accountId, "signer");
    this.step = "finish";
    const persistent = await accountReady(this.api, accountId, navigator.storage);
    await this.save(accountId);
    await completeRegistration(this.writer, this.rt.origin, this.key.publicKey);
    await this.leave();
    this.signal?.throwIfAborted();
    return { account: await openAccount(this.rt, this.key, accountId), persistent };
  }

  private async saveProgress(): Promise<void> {
    await saveRegistrationProgress(this.writer, this.rt.origin, this.key.publicKey, this.saved);
  }

  private async verifyLegacy(known: string | null): Promise<void> {
    const api = this.api;
    const ops = await listOps(this.writer);
    const creates = ops.filter(
      ({ kind }) => kind === `${api.origin} ${this.key.publicKey} POST /v1/accounts`,
    );
    const exact = creates.length === 1 && creates[0]?.opId === this.saved.ops.account;
    if (
      (known === null && !exact) ||
      (creates.length > 0 && !exact) ||
      localStorage.getItem(LEGACY_REGISTRATION) === null
    )
      throw new RegistrationUnverified();
    try {
      await pendingEnrollments(api);
    } catch (error) {
      if (known !== null || !(error instanceof ApiFailure && error.code === "unauthorized"))
        throw error;
      // An authenticated read may still see an unknown key before the old create commits.
    }
    await saveRegistrationProgress(this.writer, api.origin, this.key.publicKey, this.saved, true);
    localStorage.removeItem(LEGACY_REGISTRATION);
  }

  private async ensureAccount(invite?: string): Promise<string> {
    if (this.accountId !== null) return this.accountId;
    const db = this.writer;
    const api = this.api;
    const known = await accountOfDeviceKey(db, this.key.publicKey);
    let progress = await loadRegistrationProgress(db, api.origin, this.key.publicKey);
    if (progress === undefined) {
      await this.verifyLegacy(known);
      progress = await loadRegistrationProgress(db, api.origin, this.key.publicKey);
    }
    if (progress === undefined || progress.progress.ops.account !== this.saved.ops.account)
      throw new RegistrationUnverified();
    const info = await api.server();
    const code = invite === undefined || invite === "" ? this.initialInvite : invite;
    if (known === null && info.registration === "invite" && code === undefined) {
      await this.leave();
      throw new RegistrationInviteNeeded();
    }
    const accountId =
      known ??
      (await createAccount(
        db,
        this.baseApi,
        this.key,
        this.saved.ops.account,
        this.saved.name,
        code,
      ).catch(async (error: unknown) => {
        if (error instanceof ApiFailure && error.code === "invite_invalid") {
          delete this.initialInvite;
          if (await discardRejectedAccountOp(db, this.saved.ops.account)) {
            await this.leave();
            throw new RegistrationInviteNeeded();
          }
        }
        throw error;
      }));
    delete this.initialInvite;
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
      const db = this.writer;
      const { ops, kind } = this.saved;
      enrollment = new InitialEnrollment(
        wasm,
        db,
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
    await this.remember(purpose, (await enrollment.begin()).enrollment_id);
    await enrollment.activate(purpose === "user" ? nsec : undefined);
    enrollment.free();
    this.done[purpose] = true;
  }

  private async remember(purpose: "user" | "signer", id: string): Promise<void> {
    this.saved.enrollments = { ...this.saved.enrollments, [purpose]: id };
    await this.saveProgress();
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
    const db = this.writer;
    const probe = new InitialEnrollment(
      wasm,
      db,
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
      await this.saveProgress();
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
      await savePairingIdentity(this.writer, this.rt.origin, this.key.publicKey, identity);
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
    await this.saveProgress();
    this.user.free();
    this.user = undefined;
    this.reloaded.add("user");
    await this.leave();
    return ticket.transfer;
  }

  /** 移管の状態を確かめ、確定を催促する。completed なら run() で続ける。 */
  async checkTransfer(): Promise<TransferInfo> {
    const id = this.user?.enrollmentId ?? this.saved.transfer?.enrollmentId;
    if (id === undefined) throw new ApiFailure("invalid_request");
    await this.checkRevocation();
    await this.enter();
    try {
      await transferStatus(this.api, id);
      return await completeTransfer(this.api, id);
    } finally {
      await this.leave();
    }
  }

  async abandon(): Promise<RegistrationCancellationResult> {
    await this.enter();
    try {
      const result = await cancelRegistration(this.writer, this.api);
      if (result === "cancelled") delete this.initialInvite;
      return result;
    } finally {
      this.resetAttempts();
      await this.leave();
    }
  }

  async free(): Promise<void> {
    delete this.initialInvite;
    this.user?.free();
    this.signer?.free();
    await this.leave();
  }
}
