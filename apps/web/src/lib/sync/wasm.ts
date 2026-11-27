import type {
  CheckpointInfo,
  EpochPart,
  PublishEpoch,
  SyncHead,
  SyncKeyWrap,
  SyncRecord,
  SyncRecordHeader,
} from "@rime/api-types";
import type { DeviceKey, DeviceShare } from "../account/wasm.ts";

interface Handle {
  free(): void;
}

interface EpochKeys extends Handle {
  requestTag(client: string, id: string): string;
  secretTag(secret: Uint8Array): string;
  retryTag(job: string): string;
  uniqueTag(label: string, parts: Uint8Array[]): string;
}

export interface Checkpoint {
  header: SyncRecordHeader;
  info: CheckpointInfo;
  parts: EpochPart[];
  wraps: SyncKeyWrap[];
}

interface TrustAnchor extends Handle {
  readonly head: SyncHead;
  toBytes(): Uint8Array;
  extend(headers: SyncRecordHeader[], members?: string[]): TrustAnchor;
  follow(checkpoint: Checkpoint): TrustAnchor;
  open(key: DeviceKey, checkpoint: Checkpoint): OpenedCheckpoint;
}

interface Provisional extends Handle {
  readonly originSeq: bigint;
  readonly jobId: string;
  readonly content: Uint8Array;
}

interface OpenedCheckpoint extends Handle {
  readonly state: Uint8Array;
  readonly members: string[];
  readonly carriedTags: string[];
  readonly provisionalCount: number;
  provisionalAt(i: number): Provisional | undefined;
  anchor(): TrustAnchor;
}

interface RotationDraft {
  member_version: number;
  members: string[];
  publishers: string[];
  recoverers: string[];
  base: SyncHead;
  candidate: string;
  created_at: number;
  carried_tags: string[];
}

export interface SyncWasm {
  newCandidate(): string;
  TrustAnchor: { fromBytes(bytes: Uint8Array): TrustAnchor };
  EpochKeys: { generate(account: string, epoch: bigint): EpochKeys };
  Provisional: { create(seq: bigint, jobId: string, content: Uint8Array): Provisional };
  RecoveryGrant: { fromBytes(bytes: Uint8Array): Handle };
  openWrap(key: DeviceKey, account: string, wrap: SyncKeyWrap): EpochKeys;
  checkCheckpointInfo(info: CheckpointInfo): void;
  openRecord(
    keys: EpochKeys,
    after: SyncHead,
    members: string[],
    record: SyncRecord,
  ): Handle & { readonly head: SyncHead; readonly plaintext: Uint8Array };
  sealRecord(
    key: DeviceKey,
    keys: EpochKeys,
    draft: { after: SyncHead; created_at: number; unique_tags: string[] },
    plaintext: Uint8Array,
  ): SyncRecord;
  /** Consumes the keys, provisionals and optional grant. */
  sealCheckpoint(
    key: DeviceKey,
    keys: EpochKeys,
    draft: RotationDraft,
    state: Uint8Array,
    provisional: Provisional[],
    grant?: Handle,
  ): Handle & { parts: EpochPart[]; wraps: SyncKeyWrap[]; publish(opId: string): PublishEpoch };
}

export interface RecoveryWasm extends SyncWasm {
  grantRecovery(
    kit: DeviceKey,
    anchor: TrustAnchor,
    user: DeviceShare,
    signer: DeviceShare,
    userContext: Uint8Array,
    signerContext: Uint8Array,
    userPair: string,
    signerPair: string,
  ): Handle & { toBytes(): Uint8Array };
}

export type { EpochKeys, OpenedCheckpoint, Provisional, TrustAnchor };
