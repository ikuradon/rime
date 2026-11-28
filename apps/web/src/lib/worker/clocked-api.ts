import type { ServerInfo } from "@rime/api-types";
import { ApiClient, ApiFailure, type RequestSigner } from "../api/index.ts";
import type { ServerClock } from "./clock.ts";
import type { WorkerEvent } from "./diagnostics.ts";

/** ServerClock の時刻で動き、サーバの時刻を取るたびに ServerClock を更新する API クライアント。 */
export class ClockedApi extends ApiClient {
  /** 処理中のジョブ自身の手順が、確定した終わり（job_closed・not_found）を返したか。ほかのジョブの応答は数えない。 */
  jobEnded = false;
  /** このジョブの claim を、ほかの端末の有効なリースが拒んだか。 */
  claimHeld = false;

  constructor(
    private readonly clock: ServerClock,
    origin: string,
    signer: RequestSigner | undefined,
    transport: typeof fetch | undefined,
    requestOrigin: string,
    /** 処理中のジョブ。終了の根拠にするのはこのジョブ自身の応答だけ。 */
    private readonly jobId?: string,
    private readonly trace?: (event: WorkerEvent) => void,
    protocol: 1 | 2 = 1,
  ) {
    super(origin, signer, transport, requestOrigin, protocol);
  }

  override now(): number {
    return this.clock.now();
  }

  override hasServerTime(): boolean {
    return this.clock.known;
  }

  override async request<T>(
    method: Parameters<ApiClient["request"]>[0],
    target: string,
    body?: object,
  ): Promise<T> {
    const root = `/v1/jobs/${this.jobId ?? ""}`;
    if (
      method === "POST" &&
      target === `${root}/steps` &&
      body !== undefined &&
      "step" in body &&
      body.step === "renew_lease"
    ) {
      this.trace?.("lease-renew");
    }
    if (method !== "POST" || target !== `${root}/claim`)
      return super.request<T>(method, target, body);
    try {
      const claimed = await super.request<T>(method, target, body);
      this.trace?.("claim");
      return claimed;
    } catch (error) {
      this.trace?.("claim-failed");
      throw error;
    }
  }

  override async server(): Promise<ServerInfo> {
    const before = Date.now();
    const info = await super.server();
    this.clock.set(info.server_time, before);
    return info;
  }

  override async sendBytes<T>(
    method: "GET" | "POST" | "PUT" | "DELETE",
    target: string,
    body: Uint8Array,
  ): Promise<T> {
    try {
      return await super.sendBytes<T>(method, target, body);
    } catch (error) {
      if (
        this.jobId !== undefined &&
        target.startsWith(`/v1/jobs/${this.jobId}/`) &&
        error instanceof ApiFailure
      ) {
        if (error.code === "job_closed" || error.code === "not_found") this.jobEnded = true;
        if (
          method === "POST" &&
          target === `/v1/jobs/${this.jobId}/claim` &&
          error.code === "conflict" &&
          error.status === 409 &&
          error.retry_after_ms !== undefined
        ) {
          this.claimHeld = true;
        }
      }
      throw error;
    }
  }

  /** 処理中のジョブ自身の outcome。形が違う・取れないときは "unknown"。 */
  async outcome(jobId: string): Promise<"open" | "completed" | "closed" | "unknown"> {
    try {
      const reply = await this.request<{ job_id?: unknown; state?: unknown }>(
        "GET",
        `/v1/jobs/${jobId}/outcome`,
      );
      if (reply.job_id !== jobId) return "unknown";
      return reply.state === "open" || reply.state === "completed" || reply.state === "closed"
        ? reply.state
        : "unknown";
    } catch {
      return "unknown";
    }
  }
}
