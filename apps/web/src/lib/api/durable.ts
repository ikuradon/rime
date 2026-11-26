import { completeOp, listOps, loadOp, saveOp, type DbSource } from "../storage/index.ts";
import { jsonBytes, type ApiClient } from "./client.ts";
import { ApiFailure } from "./error.ts";

/** Replays the saved bytes with fresh request authentication. */
export class DurableRequests {
  constructor(
    private readonly source: DbSource,
    readonly client: ApiClient,
  ) {}

  private operationKind(target: string): string {
    return `${this.client.origin} ${this.client.signer?.publicKey} POST ${target}`;
  }

  async post<T>(id: string, target: string, body: () => object | Promise<object>): Promise<T> {
    const kind = this.operationKind(target);
    const stored =
      (await loadOp(this.source, id)) ??
      (await saveOp(this.source, id, { kind, detail: jsonBytes(await body()) }));
    if (stored.kind !== kind || stored.detail === null) throw new ApiFailure("storage_failed");
    try {
      return await this.client.sendBytes<T>("POST", target, stored.detail);
    } catch (error) {
      if (!(error instanceof ApiFailure) || !["network", "invalid_response"].includes(error.code)) {
        throw error;
      }
      return this.client.sendBytes<T>("POST", target, stored.detail);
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
