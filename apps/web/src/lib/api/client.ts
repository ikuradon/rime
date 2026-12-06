// oxlint-disable eslint/max-lines -- Signing, transport, and clock correction share the request lifetime.
import { currentSyncRules, MAX_BODY_BYTES, type ServerInfo } from "@rime/api-types";
import { ApiFailure, isRecord, responseFailure, SyncRulesMismatch } from "./error.ts";

type Method = "GET" | "POST" | "PUT" | "DELETE";
type RequestGuard = (method: Method, target: string, body: Uint8Array) => Promise<void>;
export interface RequestSigner {
  readonly publicKey: string;
  signRequest(request: {
    origin: string;
    method: Method;
    target: string;
    body: Uint8Array;
    key: string;
    ts: bigint;
    nonce: string;
  }): string;
}

export function opId(): string {
  return randomHex(32);
}

function randomHex(size: number): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(size)), (n) =>
    n.toString(16).padStart(2, "0"),
  ).join("");
}

export function jsonBytes(value: object): Uint8Array<ArrayBuffer> {
  let bytes: Uint8Array<ArrayBuffer>;
  try {
    bytes = new TextEncoder().encode(JSON.stringify(value));
  } catch {
    throw new ApiFailure("invalid_request");
  }
  if (bytes.length > MAX_BODY_BYTES) throw new ApiFailure("body_too_large");
  return bytes;
}

function canonicalOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.origin === value &&
      /^[a-z0-9.-]+$/u.test(url.hostname) &&
      (url.protocol === "https:" ||
        (url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname)))
    );
  } catch {
    return false;
  }
}

/** Device clients use the public origin. A Vite proxy can pass the same target through. */
export class ApiClient {
  private clockOffset = { ms: 0, synced: false };
  private requestGuard: RequestGuard | undefined;
  private requestSignal: (() => AbortSignal) | undefined;
  private beforeSignedSend?: (ts: number) => Promise<void>;
  private interruptTransport = false;

  constructor(
    readonly origin: string,
    readonly protocol: 1 | 2,
    readonly signer?: RequestSigner,
    private readonly transport: typeof fetch = globalThis.fetch.bind(globalThis),
    private readonly requestOrigin = origin,
  ) {
    if (
      (protocol !== 1 && protocol !== 2) ||
      !canonicalOrigin(origin) ||
      !canonicalOrigin(requestOrigin) ||
      (requestOrigin !== origin &&
        !/^http:\/\/(?:localhost|127\.0\.0\.1)(?::[0-9]+)?$/u.test(requestOrigin))
    ) {
      throw new ApiFailure("invalid_request");
    }
  }

  now(): number {
    return Math.floor((Date.now() + this.clockOffset.ms) / 1000);
  }

  millisecondsUntil(serverTime: number): number {
    return serverTime * 1000 - (Date.now() + this.clockOffset.ms);
  }

  hasServerTime(): boolean {
    return this.clockOffset.synced;
  }

  /** Scope cancellation to one operation while sharing the server clock. */
  withSignal(signal: AbortSignal): ApiClient {
    return this.withRequestSignal(() => signal);
  }

  withGuard(guard: RequestGuard): ApiClient {
    const client = this.copy();
    const prior = this.requestGuard;
    client.requestGuard =
      prior === undefined
        ? guard
        : async (method, target, body) => {
            await prior(method, target, body);
            await guard(method, target, body);
          };
    return client;
  }

  /** Give each HTTP request, including its response body, a fresh deadline. */
  withRequestTimeout(timeoutMs: number): ApiClient {
    return this.withRequestSignal(() => AbortSignal.timeout(timeoutMs));
  }

  /** Record authentication evidence for every transmission, including clock correction. */
  recordSignedSend(record: (ts: number) => Promise<void>): ApiClient {
    const client = this.copy();
    client.beforeSignedSend = record;
    return client;
  }

  interruptOnAbort(): ApiClient {
    const client = this.copy();
    client.interruptTransport = true;
    return client;
  }

  private copy(): ApiClient {
    const client = new ApiClient(
      this.origin,
      this.protocol,
      this.signer,
      this.transport,
      this.requestOrigin,
    );
    client.clockOffset = this.clockOffset;
    client.requestGuard = this.requestGuard;
    client.requestSignal = this.requestSignal;
    if (this.beforeSignedSend) client.beforeSignedSend = this.beforeSignedSend;
    client.interruptTransport = this.interruptTransport;
    return client;
  }

  private withRequestSignal(createSignal: () => AbortSignal): ApiClient {
    const client = this.copy();
    const outer = this.requestSignal;
    client.requestSignal =
      outer === undefined ? createSignal : () => AbortSignal.any([outer(), createSignal()]);
    return client;
  }

  async server(): Promise<ServerInfo> {
    const before = Date.now();
    const info = await this.send<ServerInfo>("GET", "/v1/server", new Uint8Array(), false);
    if (
      isRecord(info) &&
      Number.isSafeInteger(info.api_version) &&
      info.api_version !== this.protocol
    )
      throw new ApiFailure("protocol_mismatch");
    if (
      !isRecord(info) ||
      info.api_version !== this.protocol ||
      !Number.isSafeInteger(info.server_time) ||
      info.server_time < 0 ||
      typeof info.server_version !== "string" ||
      typeof info.vapid_public_key !== "string" ||
      typeof info.relay_url !== "string" ||
      !["open", "invite", "closed"].includes(info.registration)
    ) {
      throw new ApiFailure("invalid_response");
    }
    this.clockOffset.ms = info.server_time * 1000 - (before + Date.now()) / 2;
    this.clockOffset.synced = true;
    return info;
  }

  request<T>(method: Method, target: string, body?: object): Promise<T> {
    try {
      const bytes = body === undefined ? new Uint8Array() : jsonBytes(body);
      return this.sendBytes<T>(method, target, bytes).finally(() => {
        bytes.fill(0);
      });
    } catch (error) {
      return Promise.reject(
        error instanceof ApiFailure ? error : new ApiFailure("invalid_request"),
      );
    }
  }

  async sendBytes<T>(method: Method, target: string, body: Uint8Array): Promise<T> {
    if (body.length > MAX_BODY_BYTES) throw new ApiFailure("body_too_large");
    const bytes = new Uint8Array(body);
    try {
      return await this.send<T>(method, target, bytes, true);
    } catch (error) {
      if (!(error instanceof ApiFailure) || error.code !== "unauthorized") throw error;
      await this.server();
      return await this.send<T>(method, target, bytes, true);
    } finally {
      bytes.fill(0);
    }
  }

  // oxlint-disable-next-line eslint/max-lines-per-function -- Send and decode under the same request lifetime.
  private async send<T>(
    method: Method,
    target: string,
    bytes: Uint8Array<ArrayBuffer>,
    signed: boolean,
  ): Promise<T> {
    if (bytes.length > MAX_BODY_BYTES) throw new ApiFailure("body_too_large");
    if (
      target.length > 256 ||
      !/^\/v1\/[a-z0-9_-]+(?:\/[a-z0-9_-]+)*$/u.test(target) ||
      ((method === "GET" || method === "DELETE") && bytes.length > 0)
    ) {
      throw new ApiFailure("invalid_request");
    }
    const signal = this.requestSignal?.();
    signal?.throwIfAborted();
    if (this.requestGuard !== undefined) await this.requestGuard(method, target, bytes);
    signal?.throwIfAborted();
    const ts = this.now();
    const headers = this.headers(method, target, bytes, signed, ts);
    if (signed && this.beforeSignedSend !== undefined) {
      await this.beforeSignedSend(ts);
      if (this.requestGuard !== undefined) await this.requestGuard(method, target, bytes);
      signal?.throwIfAborted();
    }
    let response: Response;
    try {
      signal?.throwIfAborted();
      const received = this.transport(this.requestOrigin + target, {
        method,
        headers,
        ...(bytes.length > 0 && { body: bytes }),
        ...(signal === undefined ? {} : { signal }),
        credentials: "omit",
        redirect: "error",
        cache: "no-store",
      });
      response = await (this.interruptTransport ? abortable(received, signal) : received);
    } catch {
      if (this.interruptTransport) signal?.throwIfAborted();
      throw new ApiFailure("network");
    }
    let json: unknown;
    try {
      if (response.status !== 204) {
        const decoded: Promise<unknown> = response.json();
        json = await (this.interruptTransport ? abortable(decoded, signal) : decoded);
      }
    } catch {
      if (this.interruptTransport) signal?.throwIfAborted();
      if (signal?.aborted === true) throw new ApiFailure("network");
      throw new ApiFailure("invalid_response", response.status);
    }
    signal?.throwIfAborted();
    if (!response.ok) {
      const error = responseFailure(response.status, json);
      if (
        signed &&
        method === "POST" &&
        (target === "/v1/sync/records" || target === "/v1/sync/epochs") &&
        error.status === 409 &&
        error.code === "conflict"
      )
        await this.confirmWriteRules();
      throw error;
    }
    // Endpoints own their success type. The transport owns HTTP/error validation.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    return json as T;
  }

  private async confirmWriteRules(): Promise<void> {
    const current = currentSyncRules();
    if (this.protocol !== current.api_protocol) return;
    // A 409 is also used for normal write races. Keep it if the server's rules
    // cannot be confirmed, or if its announcement changed API protocol.
    const info = await this.withRequestTimeout(5_000)
      .interruptOnAbort()
      .server()
      .catch(() => null);
    const id = info?.rules_id;
    if (typeof id === "string" && /^[0-9a-f]{64}$/u.test(id) && id !== current.rules_id)
      throw new SyncRulesMismatch();
  }

  private headers(
    method: Method,
    target: string,
    bytes: Uint8Array,
    signed: boolean,
    ts: number,
  ): Headers {
    const headers = new Headers();
    if (bytes.length > 0) headers.set("content-type", "application/json");
    if (signed) {
      if (this.protocol === 2 && protocolTarget(target)) headers.set("X-Rime-Protocol", "2");
      try {
        if (!this.signer) throw new ApiFailure("signing_failed");
        headers.set(
          "authorization",
          this.signer.signRequest({
            origin: this.origin,
            method,
            target,
            body: bytes,
            key: this.signer.publicKey,
            ts: BigInt(ts),
            nonce: randomHex(16),
          }),
        );
      } catch {
        throw new ApiFailure("signing_failed");
      }
    }
    return headers;
  }
}

async function abortable<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  const stopped = Promise.withResolvers<never>();
  const abort = (): void => {
    stopped.reject(signal.reason);
  };
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  try {
    return await Promise.race([work, stopped.promise]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

function protocolTarget(target: string): boolean {
  return (
    target === "/v1/outbound" ||
    target === "/v1/sessions" ||
    target.startsWith("/v1/sessions/") ||
    target.startsWith("/v1/jobs/") ||
    target.startsWith("/v1/sync/")
  );
}
