// Types shared by the page, the Service Worker and the server.
// Everything here is JSON-serialisable.

export const STAGE_NAMES = [
  "idb-open",
  "read-plain",
  "read-encrypted",
  "read-cryptokey",
  "decrypt",
  "sign-plain",
  "sign-decrypted",
] as const;

export type StageName = (typeof STAGE_NAMES)[number];

/** `skip` means an earlier stage this one depends on failed. */
export type StageStatus = "ok" | "fail" | "skip";

export interface StageResult {
  readonly name: StageName;
  readonly status: StageStatus;
  /** Wall-clock time the stage took. */
  readonly ms: number;
  readonly error: string | null;
  readonly detail: string | null;
}

export type ProbeSource = "sw" | "page";

export interface ProbeResult {
  readonly pushId: string;
  readonly source: ProbeSource;
  /** Server clock when the push was sent (from the push payload); null for a page run. */
  readonly sentAt: number | null;
  /** Device clock when the probe started. */
  readonly startedAt: number;
  /** Time from the start of the probe to the end of the last stage. */
  readonly totalMs: number;
  /** Visible window clients at the start (SW) or `document.visibilityState` (page). */
  readonly visibility: string;
  readonly stages: readonly StageResult[];
  /** First stage that did not end in `ok`, or null. */
  readonly failedStage: StageName | null;
}

/** What the page puts in IndexedDB. */
export interface PlainRecord {
  readonly canary: string;
  readonly secretHex: string;
}

export interface EncryptedRecord {
  readonly iv: Uint8Array<ArrayBuffer>;
  readonly ciphertext: Uint8Array<ArrayBuffer>;
}

/** Payload of a push, as the CLI sends it. */
export interface PushPayload {
  readonly pushId: string;
  readonly sentAt: number;
  /** Id of the subscription this push was sent to (see StoredSubscription.id). */
  readonly target: string;
}

/** Body of POST /api/report. */
export type ReportBody =
  | { readonly event: "received"; readonly pushId: string; readonly sentAt: number | null }
  | { readonly event: "stage"; readonly pushId: string; readonly stage: StageName }
  | { readonly event: "result"; readonly result: ProbeResult; readonly late: boolean };

/** One line of the server log. `at` is the server clock. */
export interface LogEntry {
  readonly at: number;
  readonly kind:
    | "subscribed"
    | "push-sent"
    | "push-accepted"
    | "push-failed"
    | "sw-received"
    | "sw-stage"
    | "manual-check"
    | "result"
    | "result-late";
  readonly pushId: string | null;
  /** Subscription id the push went to, when the entry belongs to a push. */
  readonly target: string | null;
  readonly message: string;
  /** On `sw-stage`: the stage that started. */
  readonly stage?: StageName;
  /** Present on `result` and `result-late`. */
  readonly result: ProbeResult | null;
}
