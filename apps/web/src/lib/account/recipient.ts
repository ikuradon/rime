import type {
  EnrollmentReply,
  KeyPurpose,
  NewDeviceBundle,
  PendingEnrollment,
  PendingEnrollments,
} from "@rime/api-types";
import { ApiFailure, DurableRequests, opId, type ApiClient } from "../api/index.ts";
import {
  appendKnownShare,
  bindDeviceKeyToAccount,
  createShareStore,
  STORES,
  transact,
  type DbSource,
  type JsShareStore,
  type PersistentStorage,
} from "../storage/index.ts";
import { isRecord } from "../api/error.ts";
import { onSuccess } from "../storage/db.ts";
import { accountReady, cancelEnrollment, rememberDevice, type ActivePair } from "./initial.ts";
import { invalidReply, messages, purposes, StorageCheck } from "./protocol.ts";
import { verifyStoredUser } from "./pairing-state.ts";
import type { AccountWasm, DeviceKey, PairingResult, PairingSession } from "./wasm.ts";

export interface PairingIdentity {
  accountId: string;
  senderKey: string;
  anchor: Uint8Array;
  user: ActivePair & { enrollmentId: string };
  signer: ActivePair & { enrollmentId: string };
}

interface Opened {
  pending: PendingEnrollment;
  result: PairingResult;
  check: StorageCheck;
}

export function pendingEnrollments(api: ApiClient): Promise<PendingEnrollments> {
  return api.request("GET", "/v1/devices/self/enrollments");
}

function pairOf({ pending, result }: Opened): PairingIdentity["user"] {
  const share = result.share;
  try {
    return { enrollmentId: pending.enrollment_id, pairId: share.pairId, groupKey: share.publicKey };
  } finally {
    share.free();
  }
}

function isPair(value: unknown): value is PairingIdentity["user"] {
  return (
    isRecord(value) &&
    typeof value["enrollmentId"] === "string" &&
    typeof value["pairId"] === "string" &&
    typeof value["groupKey"] === "string"
  );
}

function isIdentity(value: unknown): value is PairingIdentity {
  return (
    isRecord(value) &&
    typeof value["accountId"] === "string" &&
    typeof value["senderKey"] === "string" &&
    value["anchor"] instanceof Uint8Array &&
    isPair(value["user"]) &&
    isPair(value["signer"])
  );
}

function identityKey(api: ApiClient, key: DeviceKey): string {
  return `pairing:${api.origin}:${key.publicKey}`;
}

/** Recipient-side pairing. Keep this instance alive to retry either storage confirmation. */
export class RecipientEnrollment {
  readonly inviteUntil = Date.now() + 10 * 60 * 1000;
  private session: PairingSession | undefined;
  private readonly opened = new Map<KeyPurpose, Opened>();
  private readonly requests: DurableRequests;
  private readonly activating = new Set<KeyPurpose>();
  private preparing = false;
  private pin: PairingIdentity | undefined;

  constructor(
    private readonly wasm: AccountWasm,
    private readonly db: DbSource,
    readonly api: ApiClient,
    readonly key: DeviceKey,
    private readonly kind: "browser" | "recovery_kit",
  ) {
    if (api.signer?.publicKey !== key.publicKey) throw new ApiFailure("invalid_request");
    this.session = wasm.PairingSession.create(key);
    this.requests = new DurableRequests(db, api);
  }

  invite(): string {
    if (!this.session || Date.now() >= this.inviteUntil) throw new ApiFailure("enrollment_closed");
    return this.session.invite(this.api.origin);
  }

  /** Called with a freshly opened key handle and a client signing with that key. */
  static async restartSigner(
    wasm: AccountWasm,
    db: DbSource,
    api: ApiClient,
    key: DeviceKey,
  ): Promise<RecipientEnrollment> {
    if (api.signer?.publicKey !== key.publicKey) throw new ApiFailure("invalid_request");
    const pin = await transact<PairingIdentity | undefined>(
      db,
      [STORES.meta],
      "readonly",
      undefined,
      (tx, done) => {
        const record: IDBRequest<unknown> = tx.objectStore(STORES.meta).get(identityKey(api, key));
        onSuccess(record, (value) => {
          if (isIdentity(value)) done(value);
        });
      },
    );
    if (!pin) throw new ApiFailure("storage_failed");
    await verifyStoredUser(wasm, db, pin.user);
    const reply = await api.request<EnrollmentReply>("POST", messages(pin.user.enrollmentId), {
      step: "storage_challenge",
      op_id: opId(),
    });
    if (reply?.step !== "active" || reply.pair_id !== pin.user.pairId)
      throw new ApiFailure("conflict");
    const { enrollments } = await pendingEnrollments(api);
    const old = enrollments.filter((enrollment) => enrollment.purpose === "signer");
    if (old.length > 1) throw new ApiFailure("conflict");
    if (old[0]) {
      await cancelEnrollment(api, old[0].enrollment_id);
      await new DurableRequests(db, api).forgetTarget(messages(old[0].enrollment_id));
    }
    const attempt = new RecipientEnrollment(wasm, db, api, key, "browser");
    attempt.pin = pin;
    return attempt;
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
      if (!this.session || Date.now() >= this.inviteUntil)
        throw new ApiFailure("enrollment_closed");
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
    const bundle = await this.api.request<NewDeviceBundle>(
      "GET",
      `/v1/enrollments/${id}/new-device`,
    );
    const result = session.openBundle(id, purpose, bundle);
    if (
      this.pin &&
      (this.pin.accountId !== result.accountId ||
        this.pin.senderKey !== result.senderKey ||
        this.pin.signer.groupKey !== result.groupKey)
    ) {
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
    await bindDeviceKeyToAccount(this.db, this.key.publicKey, identity.accountId);
    await transact(this.db, [STORES.meta], "readwrite", undefined, (tx) => {
      tx.objectStore(STORES.meta).put(identity, identityKey(this.api, this.key));
    });
    const opened = this.required(purpose);
    const pairId = await this.confirm(purpose, createShareStore(this.db));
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
  ): Promise<PairingIdentity & { persistent: boolean }> {
    const identity = await this.prepare();
    if (!this.pin) await this.confirmBrowser("user");
    await this.confirmBrowser("signer");
    const persistent = await accountReady(this.api, identity.accountId, storage);
    return { ...identity, persistent };
  }

  async confirm(purpose: KeyPurpose, store: JsShareStore): Promise<string> {
    const opened = this.required(purpose);
    if (this.activating.has(purpose)) throw new ApiFailure("conflict");
    this.activating.add(purpose);
    try {
      return await opened.check.activate(
        this.wasm,
        this.requests,
        opened.pending.enrollment_id,
        opened.result,
        store,
      );
    } finally {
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

  free(): void {
    this.dropInvite();
    for (const { result } of this.opened.values()) result.free();
    this.opened.clear();
  }
}
