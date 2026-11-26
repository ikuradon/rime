import type { AppendSyncRecord, AppendSyncReply } from "@rime/api-types";
import { ApiFailure } from "../api/error.ts";
import type { DbSource } from "../storage/index.ts";
import { firstLocalLog, readLatest, sameHead, type Reader } from "./read.ts";
import { rotate } from "./rotate.ts";
import { applyRecord, clientView, recordTags } from "./state.ts";
import { LogStore, type LocalLog, type VerifiedEntry } from "./store.ts";
import type {
  AppendResult,
  CatchUpResult,
  Collision,
  CurrentRequest,
  IssueSecretResult,
  LogDecision,
  LogRecord,
  PermissionLog,
  PermissionSnapshot,
  RotateResult,
  SyncUnavailable,
} from "./types.ts";
import { encode, hex, invariant, isDecision, u64 } from "./wire.ts";

export interface PermissionLogOptions extends Reader {
  db: DbSource;
  /** Trusted bytes from TrustAnchor.first, a pairing envelope, or a kit. */
  anchor: Uint8Array;
}

/** The supplied device key remains owned by the caller. */
export function openPermissionLog(options: PermissionLogOptions): PermissionLog {
  return new DevicePermissionLog(options);
}

const noKeys = new Error("no epoch keys");

class DevicePermissionLog implements PermissionLog {
  private readonly store: LogStore;
  private readonly snapshots = new WeakMap<PermissionSnapshot, LocalLog>();
  private readonly anchor: Uint8Array;

  constructor(private readonly options: PermissionLogOptions) {
    const { api, accountId, key, db, anchor } = options;
    invariant(hex(accountId) && api.signer?.publicKey === key.publicKey);
    this.anchor = anchor.slice();
    this.store = new LogStore(db, [api.origin, accountId, key.publicKey]);
  }

  async catchUp(minimumSeq = 0): Promise<CatchUpResult> {
    try {
      const row = await this.refresh(minimumSeq);
      const { state } = row;
      if (!state) throw noKeys;
      const snapshot: PermissionSnapshot = {
        head: { ...row.head },
        anchor: row.anchor.slice(),
        clients: clientView(state),
        pending: structuredClone(state.pending),
        secrets: new Set(state.secrets),
      };
      this.snapshots.set(snapshot, row);
      return { result: "current", snapshot };
    } catch (error) {
      return unavailable(error);
    }
  }

  async appendDecision(after: PermissionSnapshot, decision: LogDecision): Promise<AppendResult> {
    try {
      invariant(isDecision(decision));
      return await this.append(after, decision);
    } catch (error) {
      return unavailable(error);
    }
  }

  async issueBunkerSecret(after: PermissionSnapshot): Promise<IssueSecretResult> {
    try {
      const secret = this.options.wasm.newCandidate();
      const reply = await this.append(after, { kind: "issue_secret", secret });
      return reply.result === "appended" ? { ...reply, secret } : reply;
    } catch (error) {
      return unavailable(error);
    }
  }

  async rotateEpoch(memberVersion: number, recoveryGrant?: Uint8Array): Promise<RotateResult> {
    try {
      const row = await this.refresh(0);
      if (row.state === undefined) throw noKeys;
      const reply = await rotate(this.options, this.store, row, memberVersion, recoveryGrant);
      if (reply.result === "published") {
        const updated = await this.refresh(reply.head.seq);
        const verified = updated.entries.get(reply.head.seq);
        invariant(verified?.kind === "checkpoint" && sameHead(verified.head, reply.head));
      }
      return reply;
    } catch (error) {
      return unavailable(error);
    }
  }

  private async refresh(minimumSeq: number): Promise<LocalLog> {
    const { store, options } = this;
    // A service worker and a page can move the same device's head concurrently.
    /* oxlint-disable eslint/no-await-in-loop */
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const previous = await store.read();
      const row = previous ?? firstLocalLog(options.wasm, this.anchor);
      const previousHead = previous?.head;
      await readLatest(options, row, minimumSeq);
      if (await store.save(previousHead, row)) return row;
    }
    /* oxlint-enable eslint/no-await-in-loop */
    throw new ApiFailure("storage_failed");
  }

  private async append(after: PermissionSnapshot, decision: LogRecord): Promise<AppendResult> {
    const row = this.snapshots.get(after);
    invariant(row?.state !== undefined);
    const prepared = this.prepareAppend(row, row.state, decision);
    if (!prepared) return { result: "invalid_secret" };
    const { body, tags } = prepared;
    const reply = await this.options.api.request<AppendSyncReply>("POST", "/v1/sync/records", body);
    switch (reply.result) {
      case "appended": {
        invariant(row.epoch > 0 && u64(reply.seq) && reply.seq === row.head.seq + 1);
        const updated = await this.refresh(reply.seq);
        const entry = updated.entries.get(reply.seq);
        invariant(
          entry?.kind === "record" &&
            collisionAt(entry, tags) !== undefined &&
            JSON.stringify(entry.record) === JSON.stringify(decision),
        );
        return { result: "appended", seq: reply.seq };
      }
      case "behind":
        invariant(u64(reply.head) && reply.head >= row.head.seq);
        return { result: "behind", head: reply.head };
      case "rotation_required":
        invariant(u64(reply.member_version));
        return { result: "rotation_required", member_version: reply.member_version };
      case "tag_taken": {
        invariant(u64(reply.seq) && reply.seq > 0);
        const updated = await this.refresh(reply.seq);
        const entry = updated.entries.get(reply.seq) ?? row.entries.get(reply.seq);
        const collision = entry && collisionAt(entry, tags);
        invariant(collision !== undefined);
        return { result: "tag_taken", seq: reply.seq, collision };
      }
      default:
        throw new Error("unknown append result");
    }
  }

  private prepareAppend(
    row: LocalLog,
    state: NonNullable<LocalLog["state"]>,
    decision: LogRecord,
  ): { body: AppendSyncRecord; tags: string[] } | undefined {
    const { api, wasm, key, accountId } = this.options;
    // The server needs a valid envelope to answer rotation_required before epoch 1.
    invariant(row.wrap !== undefined || row.epoch === 0);
    const keys =
      row.wrap === undefined
        ? wasm.EpochKeys.generate(accountId, 1n)
        : wasm.openWrap(key, accountId, row.wrap);
    const plaintext = encode(decision);
    const createdAt = api.now();
    try {
      const tags = recordTags(keys, decision);
      const matched = [...row.entries.values()].some(
        (entry) => collisionAt(entry, tags) !== undefined,
      );
      if (decision.kind === "decision") {
        if (
          decision.consumeSecret !== undefined &&
          !state.secrets.has(decision.consumeSecret) &&
          !matched
        )
          return undefined;
        // The unresolved record has to fit the WASM provisional envelope during rotation.
        if (decision.effect?.kind === "connect" || decision.effect?.kind === "grant")
          invariant(plaintext.length <= 4096);
      }
      if (!matched) applyRecord(structuredClone(state), decision, row.head.seq + 1, createdAt);
      const body = {
        op_id: wasm.newCandidate(),
        record: wasm.sealRecord(
          key,
          keys,
          {
            after: row.head,
            created_at: createdAt,
            unique_tags: tags,
          },
          plaintext,
        ),
      };
      return { body, tags };
    } finally {
      plaintext.fill(0);
      keys.free();
    }
  }
}

function collisionAt(entry: VerifiedEntry, tags: string[]): Collision | undefined {
  if (entry.kind === "record") {
    const matchedTags = tags.filter((tag) => entry.tags.includes(tag));
    return matchedTags.length === 0
      ? undefined
      : { kind: "record", record: entry.record, matchedTags };
  }
  const matchedTags: string[] = [];
  const requests = new Set<CurrentRequest>();
  for (const tag of tags) {
    const request = entry.requests.get(tag);
    if (request !== undefined) {
      matchedTags.push(tag);
      requests.add(request);
    }
  }
  if (matchedTags.length === 0) return undefined;
  return { kind: "checkpoint", requests: [...requests], matchedTags };
}

function unavailable(error: unknown): SyncUnavailable {
  if (error === noKeys) return { result: "unavailable", reason: "no_epoch_keys" };
  if (
    error instanceof DOMException ||
    (error instanceof ApiFailure && error.code === "storage_failed")
  )
    return { result: "unavailable", reason: "storage" };
  if (
    error instanceof ApiFailure &&
    error.code !== "invalid_response" &&
    error.code !== "invalid_request"
  )
    return { result: "unavailable", reason: "transport" };
  return { result: "unavailable", reason: "verification" };
}
