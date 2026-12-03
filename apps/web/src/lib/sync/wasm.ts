import type {
  CheckpointInfo,
  EpochPart,
  PublishEpoch,
  SyncHead,
  SyncKeyWrap,
  SyncRecord,
  SyncRecordHeader,
  SyncRules,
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

declare const repairObservation: unique symbol;

/**
 * 読み手が自分で観測した X（docs/i6-log-repair.md「X の失敗の契約」）。`observeRepair`（read.ts）だけが作る。
 * WASM には `failed` だけが渡る（印は型の上だけ）。
 */
export interface RepairObservation {
  readonly failed: Readonly<SyncHead>;
  readonly [repairObservation]: true;
}

/** 自分のアンカーで検証した復旧版の H+1 の、署名済みの境界（P・X・H）。読むだけで、復旧の証拠にはならない。 */
export interface PublishedRepairBoundary {
  readonly previous: SyncHead;
  readonly failed: SyncHead;
  readonly head: SyncHead;
}

export type RepairEntry =
  | { kind: "record"; record: SyncRecord }
  | ({ kind: "checkpoint" } & Checkpoint);

interface TrustAnchor extends Handle {
  readonly head: SyncHead;
  toBytes(): Uint8Array;
  extend(headers: SyncRecordHeader[], members?: string[]): TrustAnchor;
  follow(checkpoint: Checkpoint): TrustAnchor;
  open(key: DeviceKey, checkpoint: Checkpoint): OpenedCheckpoint;
  /** R-c1: P のアンカーから、公開済みの復旧（X〜H と H+1）を読み手の観測で越える。状態は返さない。 */
  followRepaired(
    observation: RepairObservation,
    entries: RepairEntry[],
    checkpoint: Checkpoint,
  ): TrustAnchor;
  /** R-c2 直し 1: このアンカーの次の復旧版の checkpoint を follow と同じく検証し、署名済みの境界を返す（受理は変えない）。 */
  repairBoundary(checkpoint: Checkpoint): PublishedRepairBoundary;
  /**
   * L149: このアンカーの位置の checkpoint（ヘッダの hash が自分の head）を検証し、復旧版なら自分の head（H+1）、
   * 違えば undefined。検証に失敗すれば例外（復旧版とは返さない）。受理は変えない。
   */
  repairAtHead(checkpoint: Checkpoint): SyncHead | undefined;
  /** R-c1: 上に加えて、自分の封で H+1 の本文を開く。 */
  openRepaired(
    key: DeviceKey,
    observation: RepairObservation,
    entries: RepairEntry[],
    checkpoint: Checkpoint,
  ): OpenedCheckpoint;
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
  rules_id?: string;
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
    draft: { after: SyncHead; created_at: number; unique_tags: string[]; rules_id?: string },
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

export interface RepairBoundary {
  failed: SyncHead;
  head: SyncHead;
  registration_version: number;
}

interface RepairEnrollment {
  account_id: string;
  enrollment_id: string;
  purpose: "user" | "signer";
  initiator: string;
  recipient: string;
  head: SyncHead;
  member_version: number;
}

export interface RepairRangeInput {
  boundary: RepairBoundary;
  entries: RepairEntry[];
  registrations: RepairEnrollment[];
}

export interface RepairRound {
  store: string;
  repair_id: string;
  generation: number;
}

interface RepairGrantInput {
  round: RepairRound;
  user_pair: string;
  signer_pair: string;
  member_version: number;
  browsers: string[];
  kits: string[];
  eligible: string[];
  expired: string[];
}

interface VerifiedRepairRange extends Handle {
  readonly rules: SyncRules;
  readonly previous: SyncHead;
  readonly failed: SyncHead;
  readonly head: SyncHead;
  readonly authors: string[];
  readonly descendants: string[];
  checkGrant(grant: Handle): void;
  follow(checkpoint: Checkpoint, round: RepairRound): TrustAnchor;
  open(device: DeviceKey, checkpoint: Checkpoint, round: RepairRound): OpenedCheckpoint;
}

/** Explicit repair operations. Normal read and write paths still use SyncWasm. */
export interface LogRepairWasm extends RecoveryWasm {
  currentSyncRules(): SyncRules;
  checkRepairRange(previous: TrustAnchor, input: RepairRangeInput): VerifiedRepairRange;
  grantLogRepair(
    kit: DeviceKey,
    range: VerifiedRepairRange,
    user: DeviceShare,
    signer: DeviceShare,
    userContext: Uint8Array,
    signerContext: Uint8Array,
    input: RepairGrantInput,
    salt: Uint8Array,
    state: Uint8Array,
  ): Handle & { toBytes(): Uint8Array };
  /** Consumes the keys and grant. The salt comes from the encrypted capsule. */
  sealRepairCheckpoint(
    key: DeviceKey,
    keys: EpochKeys,
    draft: RotationDraft,
    state: Uint8Array,
    grant: Handle,
    salt: Uint8Array,
  ): ReturnType<SyncWasm["sealCheckpoint"]>;
}

export type { EpochKeys, OpenedCheckpoint, Provisional, TrustAnchor };
