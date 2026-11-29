// oxlint-disable eslint/max-lines -- The invitation, opened bundles, and storage checks share one lifetime.
import type { KeyPurpose, PendingEnrollment } from "@rime/api-types";
import { ApiFailure, DurableRequests, type ApiClient } from "../api/index.ts";
import {
  appendKnownShare,
  bindDeviceKeyToAccount,
  createShareStore,
  createQrShareStore,
  completeRegistration,
  type RegistrationLease,
  recordQr,
  type Writer,
  clearPairingIdentity,
  QR_LIFETIME_MS,
  limitRegistration,
  setRecipientDeadline,
  savePairingIdentity,
  type PairingIdentity,
  type DbSource,
  type JsShareStore,
  type PersistentStorage,
} from "../storage/index.ts";
import { accountReady } from "./devices.ts";
import { rememberDevice } from "./registration.ts";
import { invalidReply, purposes, StorageCheck } from "./protocol.ts";
import { pendingEnrollments, restartPairingState } from "./pairing-state.ts";
import { checked, isBundle } from "./responses.ts";
export type { PairingIdentity } from "../storage/index.ts";
import {
  wasmCall,
  type AccountWasm,
  type DeviceKey,
  type PairingResult,
  type PairingSession,
} from "./wasm.ts";

interface Opened {
  pending: PendingEnrollment;
  result: PairingResult;
  check: StorageCheck;
}

function pairOf({ pending, result }: Pick<Opened, "pending" | "result">): PairingIdentity["user"] {
  const share = result.share;
  try {
    return { enrollmentId: pending.enrollment_id, pairId: share.pairId, groupKey: share.publicKey };
  } finally {
    share.free();
  }
}

/** Recipient-side pairing. Keep this instance alive to retry either storage confirmation. */
export class RecipientEnrollment {
  readonly inviteUntil = Date.now() + QR_LIFETIME_MS;
  private readonly inviteMonotonicDeadline = performance.now() + QR_LIFETIME_MS;
  private session: PairingSession | undefined;
  private readonly opened = new Map<KeyPurpose, Opened>();
  private readonly requests: DurableRequests;
  private readonly activating = new Set<KeyPurpose>();
  private preparing = false;
  private pin: PairingIdentity | undefined;
  private lease?: RegistrationLease;
  private qrWriter?: Writer;
  private qrCompleted?: () => void;

  trackQr(writer: Writer, complete: () => void): void {
    if (writer !== this.db || this.kind !== "browser") throw new TypeError("invalid QR Writer");
    this.qrWriter = writer;
    this.qrCompleted = complete;
    limitRegistration(writer, this.inviteUntil - Date.now());
  }

  retainLease(lease: RegistrationLease): void {
    if (this.lease !== undefined || this.db !== lease.writer)
      throw new TypeError("recipient storage lease mismatch");
    this.lease = lease;
  }

  constructor(
    private readonly wasm: AccountWasm,
    private readonly db: DbSource,
    readonly api: ApiClient,
    readonly key: DeviceKey,
    private readonly kind: "browser" | "recovery_kit",
  ) {
    if (api.signer?.publicKey !== key.publicKey) throw new ApiFailure("invalid_request");
    this.session = wasmCall(() => wasm.PairingSession.create(key));
    this.requests = new DurableRequests(db, api);
  }

  invite(): string {
    if (!this.session || this.inviteExpired()) throw new ApiFailure("enrollment_closed");
    const session = this.session;
    return wasmCall(() => session.invite(this.api.origin));
  }

  private inviteExpired(): boolean {
    return Date.now() >= this.inviteUntil || performance.now() >= this.inviteMonotonicDeadline;
  }

  /** Recovers a partial pairing, starts a fresh pairing, or reports an already active browser. */
  static async restartSigner(
    wasm: AccountWasm,
    db: DbSource,
    api: ApiClient,
    key: DeviceKey,
    keepIdentity = false,
  ): Promise<{ status: "active" } | { status: "pairing"; attempt: RecipientEnrollment }> {
    if (api.signer?.publicKey !== key.publicKey) throw new ApiFailure("invalid_request");
    const state = await restartPairingState(wasm, db, api, key, keepIdentity);
    if (state.status === "active") return state;
    const attempt = new RecipientEnrollment(wasm, db, api, key, "browser");
    attempt.pin = state.pin;
    return { status: "pairing", attempt };
  }

  retainedUserPair(): string | undefined {
    return this.pin?.user.pairId;
  }

  async prepare(): Promise<PairingIdentity> {
    if (this.preparing) throw new ApiFailure("conflict");
    this.preparing = true;
    try {
      return await this.openBundles();
    } finally {
      this.preparing = false;
    }
  }

  private async openBundles(): Promise<PairingIdentity> {
    const tasks: readonly KeyPurpose[] = this.pin ? ["signer"] : purposes;
    if (!tasks.every((purpose) => this.opened.has(purpose))) {
      if (!this.session || this.inviteExpired()) throw new ApiFailure("enrollment_closed");
      if (this.kind === "browser") await rememberDevice(this.db, this.key);
      const { enrollments } = await pendingEnrollments(this.api);
      // Open in purpose order. One wasm session pins both boxes and the latest anchor.
      for (const purpose of tasks) {
        // oxlint-disable-next-line eslint/no-await-in-loop
        await this.openBundle(this.session, purpose, enrollments);
      }
    }
    const signer = this.required("signer");
    const user = this.opened.get("user");
    const userPair = user ? pairOf(user) : this.pin?.user;
    if (!userPair) invalidReply();
    if (
      this.kind === "recovery_kit" &&
      signer.pending.kit_generation !== user?.pending.kit_generation
    ) {
      invalidReply();
    }
    this.dropInvite();
    return {
      accountId: signer.result.accountId,
      senderKey: signer.result.senderKey,
      anchor: this.pin?.anchor ?? signer.result.anchor,
      user: userPair,
      signer: pairOf(signer),
    };
  }

  private async openBundle(
    session: PairingSession,
    purpose: KeyPurpose,
    enrollments: PendingEnrollment[],
  ): Promise<void> {
    if (this.opened.has(purpose)) return;
    const matching = enrollments.filter((entry) => entry.purpose === purpose);
    const pending = matching[0];
    if (matching.length !== 1 || pending?.bundle_ready !== true) throw new ApiFailure("not_found");
    const generation = pending.kit_generation;
    if (
      this.kind === "browser"
        ? generation !== undefined
        : generation === undefined || !Number.isSafeInteger(generation) || generation < 1
    ) {
      invalidReply();
    }
    const id = pending.enrollment_id;
    const bundle = checked(
      await this.api.request("GET", `/v1/enrollments/${id}/new-device`),
      isBundle,
    );
    if (this.inviteExpired() || this.api.millisecondsUntil(pending.expires_at) <= 0)
      throw new ApiFailure("enrollment_closed");
    const result = wasmCall(() => session.openBundle(id, purpose, bundle), "invalid_response");
    if (
      this.pin &&
      (this.pin.accountId !== result.accountId ||
        this.pin.senderKey !== result.senderKey ||
        this.pin.signer.groupKey !== result.groupKey)
    ) {
      result.free();
      invalidReply();
    }
    try {
      await this.recordBundle(purpose, pending, result);
      setRecipientDeadline(this.db, this.api.millisecondsUntil(pending.expires_at));
      this.opened.set(purpose, { pending, result, check: new StorageCheck() });
    } catch (error) {
      result.free();
      throw error;
    }
  }

  private async recordBundle(
    purpose: KeyPurpose,
    pending: PendingEnrollment,
    result: PairingResult,
  ) {
    if (this.qrWriter === undefined) return;
    const { enrollmentId: id, pairId: pair, groupKey: group } = pairOf({ pending, result });
    await recordQr(this.qrWriter, this.qrScope(), {
      id,
      purpose,
      ticket: { id, expiresAt: pending.expires_at },
      pair,
      group,
    });
  }

  private qrScope() {
    return { origin: this.api.origin, key: this.key.publicKey };
  }

  kitGeneration(): number {
    const generation = this.required("signer").pending.kit_generation;
    if (this.kind !== "recovery_kit" || generation === undefined)
      throw new ApiFailure("invalid_request");
    return generation;
  }

  async confirmBrowser(purpose: KeyPurpose): Promise<string> {
    if (this.kind !== "browser") throw new ApiFailure("invalid_request");
    const identity = await this.prepare();
    await bindDeviceKeyToAccount(this.db, this.key.publicKey, identity.accountId);
    await savePairingIdentity(this.db, this.api.origin, this.key.publicKey, identity);
    const opened = this.required(purpose);
    const pair = identity[purpose];
    const store =
      this.qrWriter === undefined
        ? createShareStore(this.db)
        : createQrShareStore(this.qrWriter, this.qrScope(), {
            id: pair.enrollmentId,
            purpose,
            pair: pair.pairId,
          });
    const pairId = await this.confirm(purpose, store);
    const share = opened.result.share;
    try {
      await appendKnownShare(this.db, identity.accountId, share.verifyingShare());
    } finally {
      share.free();
    }
    return pairId;
  }

  async finishBrowser(
    storage?: PersistentStorage,
    keepIdentity = false,
    finishRegistration = true,
  ): Promise<PairingIdentity & { persistent: boolean }> {
    const identity = await this.prepare();
    if (!this.pin) await this.confirmBrowser("user");
    await this.confirmBrowser("signer");
    const persistent = await accountReady(this.api, identity.accountId, storage);
    if (finishRegistration)
      await completeRegistration(this.db, this.api.origin, this.key.publicKey);
    if (!keepIdentity) await clearPairingIdentity(this.db, this.api.origin, this.key.publicKey);
    this.qrCompleted?.();
    await this.lease?.end();
    return { ...identity, persistent };
  }

  async confirm(purpose: KeyPurpose, store: JsShareStore): Promise<string> {
    const opened = this.required(purpose);
    if (this.activating.has(purpose)) throw new ApiFailure("conflict");
    this.activating.add(purpose);
    const share = opened.result.share;
    const binding = opened.result.binding;
    try {
      return await opened.check.activate(
        this.wasm,
        this.requests,
        opened.pending.enrollment_id,
        { share, binding },
        store,
      );
    } finally {
      binding.free();
      share.free();
      this.activating.delete(purpose);
    }
  }

  private required(purpose: KeyPurpose): Opened {
    const opened = this.opened.get(purpose);
    if (!opened) throw new ApiFailure("invalid_request");
    return opened;
  }

  private dropInvite(): void {
    this.session?.free();
    this.session = undefined;
  }

  /**
   * 期限（inviteUntil）を過ぎた招待のセッション（pairing_secret）だけを捨てる。開封済みの結果と確認は残す。
   * 開封の最中は、その呼び出しが同じセッションを使っているので触らない（呼び出し側が後でもう一度呼ぶ）。
   */
  expireInvite(): void {
    if (this.session === undefined || this.preparing || !this.inviteExpired()) return;
    this.dropInvite();
  }

  async releaseLease(): Promise<void> {
    await this.lease?.end();
  }

  free(): void {
    void this.releaseLease().catch(() => {});
    this.dropInvite();
    for (const { result } of this.opened.values()) result.free();
    this.opened.clear();
  }
}
