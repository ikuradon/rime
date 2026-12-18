// oxlint-disable eslint/max-lines, import/max-dependencies -- The invitation, opened bundles, and storage checks share one lifetime.
import type { KeyPurpose, PendingEnrollment } from "@rime/api-types";
import { ApiFailure, DurableRequests, type ApiClient } from "../api/index.ts";
import {
  appendKnownShare,
  bindDeviceKeyToAccount,
  checkRegistration,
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
  saveQrCandidate,
  loadPairingIdentity,
  requestPersistentStorage,
  type PairingIdentity,
  type DbSource,
  type JsShareStore,
  type PersistentStorage,
} from "../storage/index.ts";
import { accountReady, devices } from "./devices.ts";
import { rememberDevice } from "./registration.ts";
import { invalidReply, purposes, StorageCheck } from "./protocol.ts";
import { pendingEnrollments, restartPairingState, restartRepairPairing } from "./pairing-state.ts";
import { checked, isBundle } from "./responses.ts";
import { probeQrUser, QrRetainedClosed, confirmQrCompletion, verifyQrUser } from "./qr-pin.ts";
import { QrChecking } from "./qr-cleanup.ts";
import { retainedAnchor } from "./retained-anchor.ts";
export type { PairingIdentity } from "../storage/index.ts";
import {
  wasmCall,
  type AccountWasm,
  type DeviceKey,
  type PairingResult,
  type PairingSession,
  type PairingPin,
  type SasRecipient,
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
  private session: PairingSession | SasRecipient | undefined;
  private readonly opened = new Map<KeyPurpose, Opened>();
  private readonly requests: DurableRequests;
  private readonly activating = new Set<KeyPurpose>();
  private preparing = false;
  private pin: PairingIdentity | undefined;
  private lease?: RegistrationLease;
  private qrWriter?: Writer;
  private qrCompleted?: () => void;
  private closedRetained?: PairingIdentity;
  private checkingRetained = false;

  trackQr(writer: Writer, complete: () => void): void {
    if (writer !== this.db || this.kind !== "browser") throw new TypeError("invalid QR Writer");
    this.qrWriter = writer;
    this.qrCompleted = complete;
    if (!this.sas) limitRegistration(writer, this.inviteUntil - Date.now());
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
    retained?: { candidate: PairingIdentity; pin: PairingPin } | { candidate: PairingIdentity },
    private readonly sas?: SasRecipient,
  ) {
    if (api.signer?.publicKey !== key.publicKey) {
      if (retained !== undefined && "pin" in retained) retained.pin.free();
      sas?.free();
      throw new ApiFailure("invalid_request");
    }
    this.session =
      sas ??
      wasmCall(() =>
        retained === undefined
          ? wasm.PairingSession.create(key)
          : "pin" in retained
            ? wasm.PairingSession.createWithPin(key, retained.pin)
            : invalidReply(),
      );
    this.pin = retained?.candidate;
    this.requests = new DurableRequests(db, api);
  }

  invite(): string {
    if (!this.session || !("invite" in this.session) || this.inviteExpired())
      throw new ApiFailure("enrollment_closed");
    const session = this.session;
    return wasmCall(() => session.invite(this.api.origin));
  }

  private inviteExpired(): boolean {
    return (
      this.sas === undefined &&
      (Date.now() >= this.inviteUntil || performance.now() >= this.inviteMonotonicDeadline)
    );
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

  /**
   * F9 の N。保存の確定が版の競合になった後、同じ鍵で新しい招待を作る。確定済みの user は残し、
   * 確定しなかった用途（user が無ければ両方）だけを同じ回で受け直す。
   */
  static async restartRepair(
    wasm: AccountWasm,
    db: DbSource,
    api: ApiClient,
    key: DeviceKey,
  ): Promise<RecipientEnrollment> {
    if (api.signer?.publicKey !== key.publicKey) throw new ApiFailure("invalid_request");
    const pin = await restartRepairPairing(wasm, db, api, key);
    const attempt = new RecipientEnrollment(wasm, db, api, key, "browser");
    attempt.pin = pin;
    return attempt;
  }

  retainedUserPair(): string | undefined {
    return this.pin?.user.pairId;
  }

  closedQrUser(): PairingIdentity | undefined {
    return this.closedRetained;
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
      if (
        this.sas !== undefined &&
        tasks.some((purpose) => enrollments.filter((item) => item.purpose === purpose).length > 1)
      )
        invalidReply();
      if (
        this.qrWriter !== undefined &&
        this.pin !== undefined &&
        !enrollments.some((item) => item.purpose === "signer" && item.bundle_ready)
      )
        await this.checkRetained();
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
      // 保持した A の前回のアンカーと B の封のアンカーのうち、先にある方（ピンの検査は openBundle で済んでいる）。
      anchor: this.pin
        ? retainedAnchor(this.wasm, this.pin.anchor, signer.result.anchor)
        : signer.result.anchor,
      user: userPair,
      signer: pairOf(signer),
    };
  }

  private async openBundle(
    session: PairingSession | SasRecipient,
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
    if (this.sas !== undefined && this.qrWriter !== undefined)
      await checkRegistration(this.qrWriter);
    if (this.inviteExpired() || this.api.millisecondsUntil(pending.expires_at) <= 0)
      throw new ApiFailure("enrollment_closed");
    if (this.sas !== undefined)
      setRecipientDeadline(this.db, this.api.millisecondsUntil(pending.expires_at));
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
      if (this.sas === undefined)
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

  private async checkRetained(): Promise<void> {
    const writer = this.qrWriter;
    if (writer === undefined || this.pin === undefined) return;
    if (this.checkingRetained) throw new ApiFailure("conflict");
    this.checkingRetained = true;
    try {
      const scope = this.qrScope();
      const candidate = await loadPairingIdentity(writer, scope.origin, scope.key);
      if (candidate?.qr?.retained !== true) throw new QrChecking("saved");
      const status = await probeQrUser(writer, this.api, scope, candidate);
      if (status === "closed") {
        this.closedRetained = candidate;
        await this.releaseLease();
        throw new QrRetainedClosed();
      }
      if (status !== "active") throw new QrChecking("saved");
      (await verifyQrUser(this.wasm, writer, this.key, candidate)).free();
    } finally {
      this.checkingRetained = false;
    }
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
    if (this.qrWriter === undefined)
      await savePairingIdentity(this.db, this.api.origin, this.key.publicKey, identity);
    else await saveQrCandidate(this.qrWriter, this.qrScope(), identity, this.pin?.anchor);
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
    if (purpose === "signer") await this.checkRetained();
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
    const persistent =
      this.qrWriter === undefined
        ? await accountReady(this.api, identity.accountId, storage)
        : await this.completeQr(this.qrWriter, storage);
    if (this.qrWriter === undefined) {
      if (finishRegistration)
        await completeRegistration(this.db, this.api.origin, this.key.publicKey);
      if (!keepIdentity) await clearPairingIdentity(this.db, this.api.origin, this.key.publicKey);
    }
    this.qrCompleted?.();
    await this.lease?.end();
    return { ...identity, persistent };
  }

  /**
   * F9 の N。公開の確定まで端末一覧も Push の登録も使えない（サーバは RepairBrowser として 503）ので、
   * 二用途の保存だけを確かめ、登録の完了は公開の後に回す。識別は公開に使うので残す。
   */
  async finishRepairBrowser(storage?: PersistentStorage): Promise<PairingIdentity> {
    if (this.qrWriter !== undefined) throw new ApiFailure("invalid_request");
    const identity = await this.prepare();
    // 同じ回で受け直した場合（restartRepair）は、確定済みの user を残して signer だけを確定する。
    if (!this.pin) await this.confirmBrowser("user");
    await this.confirmBrowser("signer");
    await requestPersistentStorage(storage);
    await this.lease?.end();
    return identity;
  }

  private async completeQr(writer: Writer, storage?: PersistentStorage): Promise<boolean> {
    const scope = this.qrScope();
    const candidate = await loadPairingIdentity(writer, scope.origin, scope.key);
    if (candidate?.qr === undefined) throw new QrChecking("saved");
    await confirmQrCompletion(this.wasm, writer, scope, candidate, await devices(this.api));
    return requestPersistentStorage(storage);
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
