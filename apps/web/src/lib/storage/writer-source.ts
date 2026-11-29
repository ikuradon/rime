import type { Connection } from "./connection.ts";

declare const brand: unique symbol;
export interface Writer {
  readonly [brand]: true;
}

export type RegistrationKind =
  | "account"
  | "join"
  | "offer"
  | "recover"
  | "kit-receive"
  | "kit-offer";

export interface Current {
  key: string | null;
  revision: number;
}

export interface WriterState {
  connection: Connection;
  owner: string;
  generation: number;
  kind: RegistrationKind;
  origin: string;
  signal: AbortSignal;
  expire: AbortController;
  timer?: ReturnType<typeof setTimeout>;
  current: Current;
  replacement?: string;
  wallDeadline: number;
  monotonicDeadline: number;
  pending: Set<Promise<unknown>>;
  recipientDeadline?: true;
  cleanup?: true;
  sas?: "selected" | "comparison" | "enrollment";
}

export const MAX_REGISTRATION_MS = 15 * 60_000;
export const QR_LIFETIME_MS = 10 * 60_000;

export function canReceiveBundle(kind: RegistrationKind): boolean {
  return kind === "join" || kind === "recover" || kind === "kit-receive";
}

const writers = new WeakMap<object, WriterState>();

export function issueWriter(state: WriterState): Writer {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- issuance and identity are private
  const writer = Object.freeze({}) as Writer;
  writers.set(writer, state);
  return writer;
}

export function writerState(source: Writer | Connection): WriterState | undefined {
  return writers.get(source);
}

export function backingConnection(source: Writer | Connection): Connection {
  const writer = writers.get(source);
  if (writer !== undefined) return writer.connection;
  // Any forged value is rejected by connectionState, which verifies identity.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- identity checked at transaction opening
  return source as Connection;
}

export function checkWriter(state: WriterState): void {
  state.signal.throwIfAborted();
  if (Date.now() >= state.wallDeadline || performance.now() >= state.monotonicDeadline) {
    state.expire.abort(new DOMException("registration expired", "AbortError"));
    state.signal.throwIfAborted();
  }
}

export function limitRegistration(source: Writer | Connection, ms: number): void {
  setRegistrationDeadline(source, ms, false);
}

/** After a legacy box is authenticated, its ticket replaces the invitation waiting phase. */
export function setRecipientDeadline(source: Writer | Connection, ms: number): void {
  setRegistrationDeadline(
    source,
    Number.isFinite(ms) ? Math.min(ms, MAX_REGISTRATION_MS) : ms,
    true,
  );
}

function setRegistrationDeadline(
  source: Writer | Connection,
  ms: number,
  recipient: boolean,
): void {
  const state = writerState(source);
  if (state === undefined) throw new TypeError("registration Writer required");
  checkWriter(state);
  if (recipient && !canReceiveBundle(state.kind)) throw new TypeError("recipient Writer required");
  if (!Number.isFinite(ms) || ms <= 0) {
    state.expire.abort(new DOMException("registration expired", "AbortError"));
    state.signal.throwIfAborted();
  }
  const wallDeadline = Date.now() + ms;
  const monotonicDeadline = performance.now() + ms;
  if (recipient && state.recipientDeadline !== true) {
    state.recipientDeadline = true;
    state.wallDeadline = wallDeadline;
    state.monotonicDeadline = monotonicDeadline;
  } else {
    if (wallDeadline >= state.wallDeadline && monotonicDeadline >= state.monotonicDeadline) return;
    state.wallDeadline = Math.min(state.wallDeadline, wallDeadline);
    state.monotonicDeadline = Math.min(state.monotonicDeadline, monotonicDeadline);
  }
  scheduleWriterDeadline(state);
}

export function scheduleWriterDeadline(state: WriterState): void {
  clearTimeout(state.timer);
  state.timer = setTimeout(
    () => {
      state.expire.abort();
    },
    Math.max(
      0,
      Math.min(state.wallDeadline - Date.now(), state.monotonicDeadline - performance.now()),
    ),
  );
}
