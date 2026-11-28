import type { EnrollmentMessage, StartEnrollmentRequest } from "@rime/api-types";
import {
  completeOp,
  listOps,
  loadOp,
  saveOp,
  type DbSource,
  type TrialGate,
} from "../storage/index.ts";
import { sameBytes } from "../storage/bytes.ts";
import { jsonBytes, type ApiClient } from "./client.ts";
import { ApiFailure } from "./error.ts";

export type PublicOperation =
  | StartEnrollmentRequest
  | Extract<
      EnrollmentMessage,
      {
        step: "dkg_round1" | "storage_challenge" | "storage_check";
      }
    >;

/** Replays the saved bytes with fresh request authentication. */
export class DurableRequests {
  /** With a gate, saving a new operation commits only while that pairing generation is open. */
  constructor(
    private readonly source: DbSource,
    readonly client: ApiClient,
    private readonly gate?: TrialGate,
  ) {}

  private operationKind(target: string): string {
    return `${this.client.origin} ${this.client.signer?.publicKey} POST ${target}`;
  }

  /** Use only for requests whose complete bodies are public protocol data. */
  async post<T>(
    id: string,
    target: string,
    body: () => PublicOperation | Promise<PublicOperation>,
  ): Promise<T> {
    const kind = this.operationKind(target);
    const stored =
      (await loadOp(this.source, id)) ??
      (await saveOp(this.source, id, { kind, detail: jsonBytes(await body()) }, this.gate));
    if (stored.kind !== kind || stored.detail === null) throw new ApiFailure("storage_failed");
    return retryPost(this.client, target, stored.detail);
  }

  /** The caller supplies identical bytes on retry. IndexedDB keeps only their digest. */
  async postPrivate<T>(id: string, target: string, body: object): Promise<T> {
    const bytes = jsonBytes(body);
    try {
      const kind = this.operationKind(target);
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
      const stored = await saveOp(this.source, id, { kind, detail: digest }, this.gate);
      if (stored.kind !== kind || stored.detail === null || !sameBytes(stored.detail, digest)) {
        throw new ApiFailure("conflict");
      }
      return await retryPost<T>(this.client, target, bytes);
    } finally {
      bytes.fill(0);
    }
  }

  async has(id: string): Promise<boolean> {
    return (await loadOp(this.source, id)) !== null;
  }

  async forgetTarget(target: string): Promise<void> {
    const kind = this.operationKind(target);
    const ops = await listOps(this.source);
    await Promise.all(ops.filter((op) => op.kind === kind).map((op) => this.complete(op.opId)));
  }

  complete(id: string): Promise<void> {
    return completeOp(this.source, id);
  }
}

export async function retryPost<T>(api: ApiClient, target: string, bytes: Uint8Array): Promise<T> {
  try {
    return await api.sendBytes<T>("POST", target, bytes);
  } catch (error) {
    if (!(error instanceof ApiFailure) || !["network", "invalid_response"].includes(error.code)) {
      throw error;
    }
    return api.sendBytes<T>("POST", target, bytes);
  }
}
