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

export interface PairingPin extends Handle {}

interface PairingPinData {
  accountId: string;
  senderKey: string;
  userEnrollmentId: string;
  userPairId: string;
  userGroupKey: string;
  signerGroupKey: string;
}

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
  PairingPin: {
    verify(
      key: DeviceKey,
      saved: PairingPinData,
      share: DeviceShare,
      active: { enrollmentId: string; pairId: string },
    ): PairingPin;
  };
  PairingSession: {
    create(key: DeviceKey): PairingSession;
    createWithPin(key: DeviceKey, pin: PairingPin): PairingSession;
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
    userPairId: string,
  ): SealedBox;
}
