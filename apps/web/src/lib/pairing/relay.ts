import type { PairingKind, PairingMessage, PairingRole } from "@rime/api-types";
import { ApiFailure, type ApiClient } from "../api/index.ts";
import { isRecord } from "../api/error.ts";
import { decode, encode } from "../account/protocol.ts";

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

/** One sid's mailbox on the relay. Every call signs afresh; the relay treats same-byte retries as no-ops. */
export class PairingRelay {
  constructor(
    private readonly api: ApiClient,
    readonly sid: string,
    private readonly recordCreate?: () => Promise<void>,
  ) {}

  /** D2: PUT commit2. */
  async create(commit2: Uint8Array): Promise<void> {
    if (!this.recordCreate) throw new ApiFailure("invalid_request");
    await this.api
      .recordSignedSend(this.recordCreate)
      .request<undefined>("PUT", `/v1/pairings/${this.sid}`, relayBody("commit2", commit2));
  }

  async post(kind: PairingKind, value: Uint8Array): Promise<void> {
    await this.api.request<undefined>(
      "POST",
      `/v1/pairings/${this.sid}/messages`,
      relayBody(kind, value),
    );
  }

  async read(): Promise<RelayView> {
    const view = relayView(
      await this.api.request<unknown>("GET", `/v1/pairings/${this.sid}/messages`),
    );
    return { ...view, receivedRemaining: this.api.millisecondsUntil(view.expiresAt) };
  }
}
