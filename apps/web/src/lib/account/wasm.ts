import type { KeyPurpose, NewDeviceBundle, SealedBox } from "@rime/api-types";
import type { RequestSigner } from "../api/index.ts";
import { ApiFailure } from "../api/error.ts";
import type { JsShareStore } from "../storage/index.ts";

interface Handle {
  free(): void;
}

export interface DeviceKey extends Handle, RequestSigner {
  export(): Uint8Array;
}

export interface DeviceShare extends Handle {
  readonly pairId: string;
  readonly purpose: KeyPurpose;
  readonly publicKey: string;
  verifyingShare(): string;
  export(): Uint8Array;
}

export interface EnrollmentMaterial {
  readonly share: DeviceShare;
  readonly binding: Handle;
}

export interface EnrollmentResult extends Handle, EnrollmentMaterial {}

/** Drop wasm diagnostics at the account boundary. */
export function wasmCall<T>(
  call: () => T,
  code: "invalid_request" | "invalid_response" | "storage_failed" = "invalid_request",
): T {
  try {
    return call();
  } catch {
    throw new ApiFailure(code);
  }
}

export interface PairingResult extends EnrollmentResult {
  readonly accountId: string;
  readonly senderKey: string;
  readonly groupKey: string;
  readonly anchor: Uint8Array;
}

export interface PairingSession extends Handle {
  invite(origin: string): string;
  openBundle(id: string, purpose: KeyPurpose, bundle: NewDeviceBundle): PairingResult;
}

export type SasKind =
  | "commit1"
  | "commit2"
  | "open1"
  | "open2"
  | "confirm1"
  | "confirm2"
  | "cancel";

export interface SasMessage extends Handle {
  readonly sid: string;
  readonly kind: SasKind;
  readonly value: Uint8Array;
}

/** D1's verified handle: it can seal the A/B boxes for the verified recipient only. */
export interface SasSource extends Handle {
  readonly recipientKey: string;
  sealBundle(bundle: Uint8Array, anchor: Uint8Array): SealedBox;
  sealBundleB(bundle: Uint8Array, anchor: Uint8Array, retainedUserPairId: string): SealedBox;
}

/** D2's verified handle: it can open the boxes of the verified source and account only. */
export interface SasRecipient extends Handle {
  openBundle(id: string, purpose: KeyPurpose, bundle: NewDeviceBundle): PairingResult;
}

export interface SasAttempt extends Handle {
  receive(sid: string, kind: SasKind, value: Uint8Array): SasMessage | undefined;
  emojiIndices(): Uint8Array;
  confirmLocal(): SasMessage;
  finish(): SasSource | SasRecipient;
  finishWithPin(pin: PairingPin): SasRecipient;
}

export interface PairingPinData {
  senderKey: string;
  accountId: string;
  userEnrollmentId: string;
  userPairId: string;
  userGroupKey: string;
  signerGroupKey: string;
}

/** A verified retained A (architecture 4.5.3). Opaque; pass it to `createWithPin` or `finishWithPin`. */
export type PairingPin = Handle;

export interface AccountWasm {
  DeviceKey: { generate(): DeviceKey; open(bytes: Uint8Array): DeviceKey };
  DeviceShare: { open(bytes: Uint8Array, purpose: KeyPurpose, key: string): DeviceShare };
  DkgSession: {
    start(
      purpose: KeyPurpose,
      account: string,
      enrollment: string,
    ): Handle & {
      round1(): Uint8Array;
      round2(package1: Uint8Array): Uint8Array;
      finish(package2: Uint8Array): EnrollmentResult;
    };
  };
  PairingSession: {
    create(key: DeviceKey): PairingSession;
    createWithPin(key: DeviceKey, pin: PairingPin): PairingSession;
  };
  PairingPin: {
    verify(
      key: DeviceKey,
      saved: PairingPinData,
      storedUser: DeviceShare,
      activeUser?: { enrollmentId: string; pairId: string } | null,
    ): PairingPin;
  };
  SasAttempt: {
    startRecipientRecorded(
      key: DeviceKey,
      origin: string,
      record: (sid: string) => Promise<void>,
    ): Promise<[SasAttempt, SasMessage]>;
    acceptSource(
      key: DeviceKey,
      origin: string,
      sid: string,
      account: string,
      commitment: Uint8Array,
    ): [SasAttempt, SasMessage];
  };
  TrustAnchor: { first(account: string, key: string): Handle & { toBytes(): Uint8Array } };
  importNsec(
    nsec: string,
    account: string,
    enrollment: string,
    origin: string,
    expiresAt: bigint,
  ): EnrollmentResult & { readonly forServer: Uint8Array; readonly takeover: Uint8Array };
  storeAndRespond(
    share: DeviceShare,
    store: JsShareStore,
    binding: Handle,
    challenge: Uint8Array,
  ): Promise<Uint8Array>;
  knownSharesDigest(shares: string[]): string;
  reshareContext(
    old: DeviceShare,
    account: string,
    enrollment: string,
    recipient: string,
    known: string[],
  ): Uint8Array;
  reshareStart(
    old: DeviceShare,
    context: Uint8Array,
    commitment: Uint8Array,
    known: string[],
  ): Handle & { readonly forNewDevice: Uint8Array; readonly forServer: Uint8Array };
  sealBundle(
    key: DeviceKey,
    recipient: string,
    secret: Uint8Array,
    forNewDevice: Uint8Array,
    anchor: Uint8Array,
  ): SealedBox;
  sealBundleB(
    key: DeviceKey,
    recipient: string,
    secret: Uint8Array,
    forNewDevice: Uint8Array,
    anchor: Uint8Array,
    retainedUserPairId: string,
  ): SealedBox;
}
