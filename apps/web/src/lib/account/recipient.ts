// oxlint-disable eslint/max-lines, eslint/max-classes-per-file, import/max-dependencies -- one recipient class owns the invite and SAS paths; RetainedLost is its error
import type { KeyPurpose, PendingEnrollment } from "@rime/api-types";
import { ApiFailure, DurableRequests, type ApiClient } from "../api/index.ts";
import {
  appendKnownShare,
  bindDeviceKeyToAccount,
  createShareStore,
  clearPairingIdentity,
  savePairingIdentity,
  type PairingIdentity,
  type JsShareStore,
  type PersistentStorage,
  type Writer,
} from "../storage/index.ts";
import type { Timely } from "../pairing/guarded-api.ts";
import { accountReady } from "./devices.ts";
import { rememberDevice } from "./registration.ts";
import { invalidReply, purposes, StorageCheck } from "./protocol.ts";
import {
  pendingEnrollments,
  restartPairingState,
  retainedPin,
  retainedStatus,
} from "./pairing-state.ts";
import { checked, isBundle } from "./responses.ts";
import { sameBytes } from "../storage/bytes.ts";
export type { PairingIdentity } from "../storage/index.ts";
import {
  wasmCall,
  type AccountWasm,
  type DeviceKey,
  type PairingResult,
  type PairingSession,
  type SasRecipient,
} from "./wasm.ts";

/** What opens D2's boxes: the QR session, or the handle a SAS comparison produced. */
interface Opener {
  openBundle: PairingSession["openBundle"];
  free(): void;
}

export interface RecipientOptions {
  /** Open with this handle instead of a new QR session (SAS, or a pinned QR session). */
  opener?: Opener & Partial<Pick<PairingSession, "invite">>;
  /**
   * SAS: the window after this device's own finish. It replaces the QR invite's 10 minutes
   * for opening and for storage confirmation, and each enrollment's `expires_at` also applies.
   */
  until?: { expired(): boolean };
  /** Checks that this tab still owns the open generation, before each step that acts. */
  guard?: () => Promise<void>;
  /** A retained A (architecture 4.5.3): only B is accepted. */
  pin?: PairingIdentity;
  /**
   * Binds the enrollment's requests to the open generation: it returns `api` with the generation
   * check first and `timely` (the window checks) last, as one transport, so that nothing
   * asynchronous sits between the deadline check and the send. Used for SAS and for QR alike.
   */
  guardTransport?: (api: ApiClient, timely: Timely | undefined) => ApiClient;
}

/** The retained A is gone for good (the server said so). B-only retry cannot go on (4.5.3). */
function requestUrl(input: string | URL | Request): string {
  return typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
}

export class RetainedLost extends Error {
  constructor() {
    super("retained_a_lost");
    this.name = "RetainedLost";
  }
}

interface Opened {
  pending: PendingEnrollment;
  result: PairingResult;
  check: StorageCheck;
}

function pairOf({ pending, result }: Opened): PairingIdentity["user"] {
  const share = result.share;
  try {
    return { enrollmentId: pending.enrollment_id, pairId: share.pairId, groupKey: share.publicKey };
  } finally {
    share.free();
  }
}

/** Recipient-side pairing. Keep this instance alive to retry either storage confirmation. */
export class RecipientEnrollment {
  readonly inviteUntil = Date.now() + 10 * 60 * 1000;
  private session: (Opener & Partial<Pick<PairingSession, "invite">>) | undefined;
  private readonly until: RecipientOptions["until"];
  private readonly guard: RecipientOptions["guard"];
  /** The writer of this enrollment: with SAS, it also stops at this device's own window. */
  private readonly db: Writer;
  private readonly opened = new Map<KeyPurpose, Opened>();
  private readonly requests: DurableRequests;
  private readonly activating = new Set<KeyPurpose>();
  private preparing = false;
  private pin: PairingIdentity | undefined;

  constructor(
    private readonly wasm: AccountWasm,
    db: Writer,
    readonly api: ApiClient,
    readonly key: DeviceKey,
    private readonly kind: "browser" | "recovery_kit",
    options: RecipientOptions = {},
  ) {
    if (api.signer?.publicKey !== key.publicKey) throw new ApiFailure("invalid_request");
    this.session = options.opener ?? wasmCall(() => wasm.PairingSession.create(key));
    const { until } = options;
    this.until = until;
    this.guard = options.guard;
    this.pin = options.pin;
    // SAS: nothing is written after this device's window, in the write's own transaction.
    this.db = until === undefined ? db : db.within(() => until.expired());
    // SAS: nothing is sent after this device's window, nor for an enrollment past its own expiry,
    // whatever the delay since the last check (a durable operation, a re-signed retry). The
    // check is the last one before the send, after the generation's.
    const timely: Timely | undefined =
      until === undefined
        ? undefined
        : (path, method) => {
            this.assertSendable(path, method);
          };
    const bound =
      options.guardTransport === undefined
        ? timely === undefined
          ? api
          : api.withTransport((inner) => (input, init) => {
              timely(new URL(requestUrl(input)).pathname, init?.method);
              return inner(input, init);
            })
        : options.guardTransport(api, timely);
    this.api = bound;
    // Finished operations are forgotten even after this device's window: only saving is limited.
    this.requests = new DurableRequests(this.db, bound, db);
  }

  /** SAS: D2 holds the verified handle; there is no QR invite and no secret to show. */
  static fromSas(
    wasm: AccountWasm,
    db: Writer,
    api: ApiClient,
    key: DeviceKey,
    handle: SasRecipient,
    options: Pick<RecipientOptions, "until" | "guard" | "pin" | "guardTransport"> = {},
  ): RecipientEnrollment {
    return new RecipientEnrollment(wasm, db, api, key, "browser", { ...options, opener: handle });
  }

  /** A QR session that accepts only B for the retained A. */
  static async withPin(
    wasm: AccountWasm,
    db: Writer,
    api: ApiClient,
    key: DeviceKey,
    pin: PairingIdentity,
    options: Pick<RecipientOptions, "guard" | "guardTransport"> = {},
  ): Promise<RecipientEnrollment> {
    const verified = await retainedPin(wasm, db, key, pin);
    const session = wasmCall(() => wasm.PairingSession.createWithPin(key, verified));
    return new RecipientEnrollment(wasm, db, api, key, "browser", {
      ...options,
      opener: session,
      pin,
    });
  }

  invite(): string {
    const session = this.session;
    if (session?.invite === undefined || Date.now() >= this.inviteUntil) {
      throw new ApiFailure("enrollment_closed");
    }
    const invite = session.invite.bind(session);
    return wasmCall(() => invite(this.api.origin));
  }

  /** Closed by time: the SAS enrollment window, or the QR invite's 10 minutes. */
  private lapsed(): boolean {
    return this.until === undefined ? Date.now() >= this.inviteUntil : this.until.expired();
  }

  /** Recovers a partial pairing, starts a fresh pairing, or reports an already active browser. */
  static async restartSigner(
    wasm: AccountWasm,
    db: Writer,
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
      this.assertOpen();
      if (this.guard !== undefined) await this.guard();
      if (this.kind === "browser") await rememberDevice(this.db, this.key);
      const { enrollments } = await pendingEnrollments(this.api).catch((error: unknown) => {
        // With a retained A this key is known to the server: "forbidden" means it was revoked.
        if (this.pin && error instanceof ApiFailure && error.code === "forbidden") {
          throw new RetainedLost();
        }
        throw error;
      });
      this.assertOpen();
      if (this.guard !== undefined) await this.guard();
      // Open in purpose order. One wasm session pins both boxes and the latest anchor.
      for (const purpose of tasks) {
        // oxlint-disable-next-line eslint/no-await-in-loop
        await this.openBundle(purpose, enrollments);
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

  /**
   * Called before each step that acts: the generation is still ours, and (opening) this device's
   * window has not closed. Throws `TrialClosed` or `enrollment_closed`.
   */
  private async alive(): Promise<void> {
    this.assertOpen();
    if (this.guard !== undefined) await this.guard();
  }

  private assertSendable(path: string, method: string | undefined): void {
    if (this.until?.expired() === true) throw new ApiFailure("enrollment_closed");
    const id = /^\/v1\/enrollments\/([0-9a-f]{64})\/messages$/u.exec(path)?.[1];
    if (method !== "POST" || id === undefined) return;
    for (const { pending } of this.opened.values()) {
      if (pending.enrollment_id === id && this.api.now() >= pending.expires_at) {
        throw new ApiFailure("enrollment_closed");
      }
    }
  }

  /** Synchronous: the invite session is there and this device's window has not closed. */
  private assertOpen(): void {
    if (!this.session || this.lapsed()) throw new ApiFailure("enrollment_closed");
  }

  private async retainedLost(): Promise<boolean> {
    if (this.pin === undefined) return false;
    const lost = (await retainedStatus(this.db, this.api, this.pin)) === "lost";
    if (this.guard !== undefined) await this.guard();
    return lost;
  }

  /** SAS: before a step that writes or sends for an opened enrollment. QR keeps its old rules. */
  private async aliveFor(pending: PendingEnrollment): Promise<void> {
    if (this.guard !== undefined) await this.guard();
    if (
      this.until !== undefined &&
      (this.until.expired() || this.api.now() >= pending.expires_at)
    ) {
      throw new ApiFailure("enrollment_closed");
    }
  }

  private async openBundle(purpose: KeyPurpose, enrollments: PendingEnrollment[]): Promise<void> {
    if (this.opened.has(purpose)) return;
    const matching = enrollments.filter((entry) => entry.purpose === purpose);
    const pending = matching[0];
    if (matching.length !== 1 || pending?.bundle_ready !== true) {
      // While B has not come, a retained A that is gone for good must still end this attempt.
      if (this.pin && purpose === "signer" && (await this.retainedLost())) throw new RetainedLost();
      throw new ApiFailure("not_found");
    }
    // SAS: the enrollment's own expiry also closes opening, even inside our 15 minutes.
    if (this.until !== undefined && this.api.now() >= pending.expires_at) {
      throw new ApiFailure("enrollment_closed");
    }
    await this.alive();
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
    // The answer may come back after the generation closed or the window ended: do not open it then.
    await this.alive();
    if (this.until !== undefined) await this.aliveFor(pending);
    const session = this.session;
    if (session === undefined) throw new ApiFailure("enrollment_closed");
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
    // The retained A's trust anchor must be the one this B carries (I4c review, Low-2).
    if (this.pin && !sameBytes(this.pin.anchor, result.anchor)) {
      result.free();
      invalidReply();
    }
    this.opened.set(purpose, { pending, result, check: new StorageCheck() });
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
    const opened = this.required(purpose);
    await this.aliveFor(opened.pending);
    // A retained A must still be active right before B is confirmed (4.5.3). A definite loss
    // ends this B-only attempt; an unreachable server does not.
    if (this.pin && purpose === "signer") {
      if ((await retainedStatus(this.db, this.api, this.pin)) === "lost") throw new RetainedLost();
      await this.aliveFor(opened.pending);
    }
    await bindDeviceKeyToAccount(this.db, this.key.publicKey, identity.accountId);
    await this.aliveFor(opened.pending);
    await savePairingIdentity(this.db, this.api.origin, this.key.publicKey, identity);
    await this.aliveFor(opened.pending);
    // The share is written only while the generation is open, this device's window and this
    // enrollment's own expiry have not passed, all checked in the write's own transaction.
    const expiry = opened.pending.expires_at;
    const writer =
      this.until === undefined ? this.db : this.db.within(() => this.api.now() >= expiry);
    const pairId = await this.confirm(purpose, createShareStore(writer));
    const share = opened.result.share;
    try {
      await this.aliveFor(opened.pending);
      await appendKnownShare(this.db, identity.accountId, share.verifyingShare());
    } finally {
      share.free();
    }
    return pairId;
  }

  async finishBrowser(
    storage?: PersistentStorage,
    keepIdentity = false,
  ): Promise<PairingIdentity & { persistent: boolean }> {
    const identity = await this.prepare();
    if (!this.pin) await this.confirmBrowser("user");
    await this.confirmBrowser("signer");
    const persistent = await accountReady(this.api, identity.accountId, storage);
    if (!keepIdentity) await clearPairingIdentity(this.db, this.api.origin, this.key.publicKey);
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
        () => this.aliveFor(opened.pending),
      );
    } catch (error) {
      // A refused write of a closed generation surfaces as a storage failure: report what it is.
      await this.aliveFor(opened.pending);
      throw error;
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
    if (this.session === undefined || this.preparing || !this.lapsed()) return;
    this.dropInvite();
  }

  free(): void {
    this.dropInvite();
    for (const { result } of this.opened.values()) result.free();
    this.opened.clear();
  }
}
