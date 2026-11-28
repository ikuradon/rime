import type { EnrollmentMessage, StartEnrollmentRequest } from "@rime/api-types";
import { completeOp, listOps, loadOp, saveOp, type Writer } from "../storage/index.ts";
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
  /**
   * Saving or forgetting an operation is a write of the writer: for a pairing generation's writer
   * it commits only while that generation is the open one, checked in the same transaction.
   * `cleaner` forgets finished operations; it may be a writer without the deadline that stops
   * `source` (clearing retry material is still right after a window has passed).
   */
  constructor(
    private readonly source: Writer,
    readonly client: ApiClient,
    private readonly cleaner: Writer = source,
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
      (await saveOp(this.source, id, { kind, detail: jsonBytes(await body()) }));
    if (stored.kind !== kind || stored.detail === null) throw new ApiFailure("storage_failed");
    return retryPost(this.client, target, stored.detail);
  }

  /** The caller supplies identical bytes on retry. IndexedDB keeps only their digest. */
  async postPrivate<T>(id: string, target: string, body: object): Promise<T> {
    const bytes = jsonBytes(body);
    try {
      const kind = this.operationKind(target);
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
      const stored = await saveOp(this.source, id, { kind, detail: digest });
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
    return completeOp(this.cleaner, id);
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
