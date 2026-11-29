import { cleanupQr } from "./qr-cleanup-writer.ts";
import { connectionState } from "./connection-state.ts";
import { revokedKey } from "./current-device.ts";
import { onSuccess, write, type DbSource } from "./db.ts";
import {
  incrementRevision,
  OWNER,
  parseOwner,
  parseReservation,
  readCurrent,
  RESERVATION,
  type Owner,
} from "./ownership-rows.ts";
import { STORES } from "./schema.ts";
import {
  backingConnection,
  canReceiveBundle,
  checkWriter,
  issueWriter,
  writerState,
  scheduleWriterDeadline,
  MAX_REGISTRATION_MS,
  QR_LIFETIME_MS,
  type Current,
  type RegistrationKind,
  type Writer,
  type WriterState,
} from "./writer-source.ts";

export const DEVICE_WRITE_LOCK = "rime:device-write";

export class RegistrationBusy extends Error {
  constructor() {
    super("recovery_in_progress");
    this.name = "RegistrationBusy";
  }
}

interface RegistrationOptions {
  kind: RegistrationKind;
  origin: string;
  /** undefined permits inspecting the current key after acquiring the lock. */
  expected?: string | null;
  /** An implicit resume may only use a key already reserved for this procedure. */
  resumeReserved?: boolean;
  signal?: AbortSignal;
  mode?: "sas";
  cleanupQr?: (writer: Writer) => Promise<void>;
}

export interface RegistrationLease {
  readonly writer: Writer;
  readonly signal: AbortSignal;
  end(): Promise<void>;
}

// oxlint-disable-next-line eslint/max-lines-per-function -- Check the reservation and install ownership atomically.
function claim(
  db: DbSource,
  { kind, origin, expected, resumeReserved }: RegistrationOptions,
  signal: AbortSignal,
): Promise<{ owner: Owner; current: Current; replacement?: string }> {
  const id = crypto.randomUUID();
  return write<{ owner: Owner; current: Current; replacement?: string } | undefined>(
    db,
    "registration-owner",
    undefined,
    (tx, done, fail) => {
      const meta = tx.objectStore(STORES.meta);
      onSuccess<unknown>(meta.get(OWNER), (value) => {
        const previous = parseOwner(value);
        readCurrent(meta, (current) => {
          const install = (replacement?: string): void => {
            if (expected !== undefined && current.key !== expected && replacement === undefined) {
              fail(new Error("registration current device changed"));
              return;
            }
            onSuccess<unknown>(meta.get(RESERVATION), (saved) => {
              const reservation = parseReservation(saved);
              if (
                reservation === undefined
                  ? resumeReserved === true && current.key !== null && replacement === undefined
                  : reservation.key !== current.key ||
                    reservation.origin !== origin ||
                    reservation.kind !== kind
              ) {
                fail(new Error("another registration is reserved"));
                return;
              }
              const owner: Owner = {
                v: 5,
                id,
                generation: incrementRevision(previous?.generation ?? 0),
                held: true,
                kind,
                origin,
              };
              meta.put(owner, OWNER);
              done({ owner, current, ...(replacement === undefined ? {} : { replacement }) });
            });
          };
          if (current.key === null) install();
          else {
            const key = current.key;
            onSuccess(meta.count(revokedKey(origin, key)), (count) => {
              if (count === 0) install();
              else if (canReceiveReplacement(kind) && (expected === null || expected === undefined))
                install(key);
              else fail(new Error("registration current device revoked"));
            });
          }
        });
      });
    },
    signal,
  ).then((claimed) => {
    if (claimed === undefined) throw new Error("registration ownership missing");
    return claimed;
  });
}

function canReceiveReplacement(kind: RegistrationKind): boolean {
  return kind === "account" || kind === "join" || kind === "recover";
}

function release(db: DbSource, owner: Owner): Promise<void> {
  return write(
    db,
    "registration-owner",
    undefined,
    (tx) => {
      const meta = tx.objectStore(STORES.meta);
      onSuccess<unknown>(meta.get(OWNER), (value) => {
        const now = parseOwner(value);
        if (now?.id === owner.id && now.generation === owner.generation)
          meta.put({ ...owner, held: false }, OWNER);
      });
    },
    AbortSignal.timeout(20_000),
  );
}

function writerLifetime(db: DbSource, options: RegistrationOptions) {
  const control = new AbortController();
  const wallDeadline = Date.now() + MAX_REGISTRATION_MS;
  const monotonicDeadline = performance.now() + MAX_REGISTRATION_MS;
  const maximum =
    MAX_REGISTRATION_MS +
    (canReceiveBundle(options.kind) || options.mode === "sas" ? QR_LIFETIME_MS : 0);
  const signals = [
    control.signal,
    connectionState(backingConnection(db)).lifetime(),
    AbortSignal.timeout(maximum),
  ];
  if (options.signal !== undefined) signals.push(options.signal);
  const signal = AbortSignal.any(signals);
  const onHide = (): void => {
    control.abort();
  };
  globalThis.addEventListener?.("pagehide", onHide);
  return {
    control,
    signal,
    wallDeadline,
    monotonicDeadline,
    dispose: () => {
      globalThis.removeEventListener?.("pagehide", onHide);
      control.abort();
    },
  };
}

// oxlint-disable-next-line eslint/max-lines-per-function -- The lock and the published lease have a shared lifetime.
async function holdRegistration(
  db: DbSource,
  options: RegistrationOptions,
  lifetime: ReturnType<typeof writerLifetime>,
  ready: PromiseWithResolvers<RegistrationLease>,
  released: Promise<void>,
): Promise<void> {
  const { signal, control, wallDeadline, monotonicDeadline } = lifetime;
  const { owner, current, replacement } = await claim(
    db,
    options,
    AbortSignal.any([signal, AbortSignal.timeout(MAX_REGISTRATION_MS)]),
  );
  const state: WriterState = {
    connection: backingConnection(db),
    owner: owner.id,
    generation: owner.generation,
    kind: owner.kind,
    origin: owner.origin,
    current,
    ...(replacement === undefined ? {} : { replacement }),
    signal,
    expire: control,
    wallDeadline,
    monotonicDeadline,
    pending: new Set(),
    ...(options.mode === "sas" && { sas: "selected" }),
  };
  const writer = issueWriter(state);
  const ended = Promise.withResolvers<void>();
  const wake = (): void => {
    ended.resolve();
  };
  signal.addEventListener("abort", wake, { once: true });
  try {
    checkWriter(state);
    scheduleWriterDeadline(state);
    ready.resolve({
      writer,
      signal,
      end: () => {
        control.abort();
        return released;
      },
    });
    await ended.promise;
  } finally {
    control.abort();
    clearTimeout(state.timer);
    signal.removeEventListener("abort", wake);
    await Promise.allSettled(state.pending);
    try {
      if (options.cleanupQr !== undefined) {
        // Failed reconciliation leaves evidence for the next owner to check.
        await cleanupQr(db, owner, state, options.cleanupQr).catch(() => {});
      }
    } finally {
      await release(db, owner);
    }
  }
}

/** Ownership is installed only while the shared Web Lock is held. */
export function acquireRegistration(
  db: DbSource,
  options: RegistrationOptions,
): Promise<RegistrationLease> {
  const locks = globalThis.navigator?.locks;
  if (locks === undefined) return Promise.reject(new Error("recovery_lock_unavailable"));
  if (writerState(db) !== undefined)
    return Promise.reject(new TypeError("registration already held"));
  if (options.cleanupQr !== undefined && options.kind !== "join" && options.kind !== "offer")
    return Promise.reject(new TypeError("QR registration required"));
  if (options.mode === "sas" && options.kind !== "join" && options.kind !== "offer")
    return Promise.reject(new TypeError("browser pairing required"));

  const ready = Promise.withResolvers<RegistrationLease>();
  const released = Promise.withResolvers<void>();
  // The caller may abandon the lease without waiting on the DB release.
  void released.promise.catch(() => {});
  const lifetime = writerLifetime(db, options);
  const lockName = connectionState(backingConnection(db)).lockName ?? DEVICE_WRITE_LOCK;
  void locks
    .request(lockName, { mode: "exclusive", ifAvailable: true }, async (lock) => {
      if (lock === null) throw new RegistrationBusy();
      lifetime.signal.throwIfAborted();
      await holdRegistration(db, options, lifetime, ready, released.promise);
    })
    .then(
      () => {
        released.resolve();
        return null;
      },
      (error: unknown) => {
        ready.reject(error);
        released.reject(error);
        return null;
      },
    )
    .finally(lifetime.dispose);
  return ready.promise;
}

export async function duringRegistration<T>(
  db: DbSource,
  options: RegistrationOptions,
  work: (writer: Writer, signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const lease = await acquireRegistration(db, options);
  try {
    return await work(lease.writer, lease.signal);
  } finally {
    await lease.end();
  }
}

export function registrationSignal(source: DbSource): AbortSignal | undefined {
  const state = writerState(source);
  if (state !== undefined) checkWriter(state);
  return state?.signal;
}

export function isQrCleanupWriter(source: Writer): boolean {
  return writerState(source)?.cleanup === true;
}
