import type { PairingKind, PairingMessage, PairingRole } from "@rime/api-types";
import { ApiFailure, type ApiClient } from "../api/index.ts";
import { isRecord } from "../api/error.ts";
import { decode, encode } from "../account/protocol.ts";
import { ClockFailure } from "./clock-failure.ts";
import { CreateIncomplete } from "./create-incomplete.ts";
import { CreateUnconfirmed } from "./create-unconfirmed.ts";

const KINDS: readonly PairingKind[] = [
  "commit1",
  "commit2",
  "open1",
  "open2",
  "confirm1",
  "confirm2",
  "cancel",
];

export interface RelayMessage {
  role: PairingRole;
  kind: PairingKind;
  value: Uint8Array;
}

export interface RelayView {
  /** Fixed Unix-seconds deadline of the mailbox (exclusive). */
  expiresAt: number;
  receivedRemaining: number;
  messages: RelayMessage[];
}

function isKind(value: unknown): value is PairingKind {
  return typeof value === "string" && KINDS.some((kind) => kind === value);
}

/** Validates the relay's answer. Anything else is an invalid response, not a message. */
export function relayView(value: unknown): Omit<RelayView, "receivedRemaining"> {
  if (
    !isRecord(value) ||
    typeof value["expires_at"] !== "number" ||
    !Number.isSafeInteger(value["expires_at"]) ||
    !Array.isArray(value["messages"]) ||
    value["messages"].length > 16
  ) {
    throw new ApiFailure("invalid_response");
  }
  const messages = value["messages"].map((entry: unknown): RelayMessage => {
    if (
      !isRecord(entry) ||
      Object.keys(entry).length !== 2 ||
      (entry["role"] !== "d1" && entry["role"] !== "d2")
    ) {
      throw new ApiFailure("invalid_response");
    }
    const message = entry["message"];
    if (
      !isRecord(message) ||
      Object.keys(message).length !== 2 ||
      !isKind(message["kind"]) ||
      typeof message["value"] !== "string" ||
      !/^[a-zA-Z0-9_-]{0,243}$/u.test(message["value"])
    ) {
      throw new ApiFailure("invalid_response");
    }
    if ((message["kind"] === "cancel") !== (message["value"] === "")) {
      throw new ApiFailure("invalid_response");
    }
    const kind = message["kind"];
    const bytes = decode(message["value"]);
    if (
      encode(bytes) !== message["value"] ||
      (kind !== "cancel" && (kind.endsWith("1") ? "d1" : "d2") !== entry["role"])
    )
      throw new ApiFailure("invalid_response");
    return { role: entry["role"], kind, value: bytes };
  });
  return { expiresAt: value["expires_at"], messages };
}

/** The wire body of a relay message: kind and one unpadded base64url value. */
export function relayBody(kind: PairingKind, value: Uint8Array): PairingMessage {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- kind and value are paired by the caller
  return { kind, value: kind === "cancel" ? "" : encode(value) } as PairingMessage;
}

const CLOCK = "/v1/server";
/** Answers that leave a create's outcome open; the driver retries them with the same bytes. */
const RETRIED: ReadonlySet<string> = new Set(["network", "unavailable", "internal"]);

/** An answer from the relay that settles the request: neither lost, unreadable nor retried. */
function settled(error: unknown): boolean {
  return (
    error instanceof ApiFailure &&
    error.status !== undefined &&
    error.code !== "invalid_response" &&
    !RETRIED.has(error.code)
  );
}

/** Whether the error came out of an HTTP exchange, not a check before it. */
function exchanged(error: ApiFailure): boolean {
  return (
    error.status !== undefined || error.code === "network" || error.code === "invalid_response"
  );
}

/** Reports, before each request, whether it is the clock sync a 401 starts. */
function watchClock(api: ApiClient, onRequest: (clock: boolean) => void): ApiClient {
  return api.withGuard((method, target) => {
    onRequest(method === "GET" && target === CLOCK);
    return Promise.resolve();
  });
}

/** One sid's mailbox on the relay. Every call signs afresh; the relay treats same-byte retries as no-ops. */
export class PairingRelay {
  constructor(
    private readonly api: ApiClient,
    readonly sid: string,
    private readonly recordCreate?: () => Promise<void>,
  ) {}

  private sent = false;

  /**
   * Whether a create of this attempt recorded its publication and then ended without an answer
   * that settled it, so the relay may hold it. Kept across retries for the screen only.
   */
  get createUnconfirmed(): boolean {
    return this.sent;
  }

  /**
   * D2: PUT commit2. A failure before the publication is recorded is thrown as is: nothing was
   * sent. After it, an `ApiFailure` is a relay answer, a lost connection (retried with the same
   * bytes) or this device's own check before transport, and is thrown as is. A time limit, another
   * exception or an unreadable answer becomes `CreateUnconfirmed`. A failure in the HTTP exchange
   * of the clock sync that a 401 starts becomes `ClockFailure`. The watch runs after the client's
   * other checks, so an exception while it still marks the clock sync may be that sync's time
   * limit or a check before the re-sent PUT: it becomes `CreateIncomplete`, which names neither.
   * A typed failure of such a check is this device's own and is thrown as is.
   */
  async create(commit2: Uint8Array): Promise<void> {
    const record = this.recordCreate;
    if (!record) throw new ApiFailure("invalid_request");
    let recorded = false;
    let clock = false;
    const api = watchClock(
      this.api.recordSignedSend(async () => {
        await record();
        recorded = true;
      }),
      (current) => {
        clock = current;
        // The clock sync follows a 401: the relay answered the recorded PUT before it.
        if (current) recorded = false;
      },
    );
    try {
      await api.request<undefined>(
        "PUT",
        `/v1/pairings/${this.sid}`,
        relayBody("commit2", commit2),
      );
    } catch (error) {
      if (recorded && !settled(error)) this.sent = true;
      if (recorded && (!(error instanceof ApiFailure) || error.code === "invalid_response"))
        throw new CreateUnconfirmed(error);
      if (clock && error instanceof ApiFailure && exchanged(error)) throw new ClockFailure(error);
      if (clock && !(error instanceof ApiFailure)) throw new CreateIncomplete(error);
      throw error;
    }
  }

  async post(kind: PairingKind, value: Uint8Array): Promise<void> {
    await this.watched((api) =>
      api.request<undefined>("POST", `/v1/pairings/${this.sid}/messages`, relayBody(kind, value)),
    );
  }

  async read(beforeDecode?: () => void): Promise<RelayView> {
    const answer = await this.watched((api) =>
      api.request<unknown>("GET", `/v1/pairings/${this.sid}/messages`),
    );
    beforeDecode?.();
    const view = relayView(answer);
    return { ...view, receivedRemaining: this.api.millisecondsUntil(view.expiresAt) };
  }

  /** Runs one request; a failure of the clock sync it starts becomes `ClockFailure`. */
  private async watched<T>(run: (api: ApiClient) => Promise<T>): Promise<T> {
    let clock = false;
    try {
      return await run(
        watchClock(this.api, (current) => {
          clock = current;
        }),
      );
    } catch (error) {
      if (clock && error instanceof ApiFailure && exchanged(error)) throw new ClockFailure(error);
      throw error;
    }
  }
}
