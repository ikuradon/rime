/**
 * t511 (M1): the marks of `write-marks.ts` and how they are read. A mark is a Web Lock whose name carries everything:
 * the lock manager is outside the context's process, so it shows the mark while the context exists, frozen or not, and
 * drops it with the context. Nothing is stored. Outside the sync-rules validation closure.
 */
import { diagnosticUuid } from "./diagnostic-fields.ts";
import { STORES } from "./schema.ts";

/** A readwrite that has not started this long is shown as waiting (its mark is taken when it is asked for). */
export const WAITING_MS = 2000;
/** A started write this old that has not ended is listed even when nothing waits; it is not then a proven holder. */
export const HOLDER_MS = 3000;
/** The lock manager gets this long to answer. */
const QUERY_MS = 2000;

const PREFIX = "rime-write-mark";

export interface WriteMark {
  context: "page" | "sw";
  /** Random ID of the page document or of the service worker global (a start of it). */
  instance: string;
  build?: string;
  /** The storage operation (a code name), when its caller named one. */
  label?: string;
  /** Store names joined with `+`. */
  stores: string;
  state: "started" | "waiting";
  /** `started`: the first success. `waiting`: when the transaction was asked for. */
  since: number;
  /** The lock manager's ID of the client that holds the mark. */
  clientId?: string;
}

const storeNames: ReadonlySet<string> = new Set(Object.values(STORES));
const code = /^[a-z][a-z0-9-]{0,39}$/u;
const build = /^[0-9A-Za-z._-]{1,40}$/u;
const client = /^[0-9A-Za-z-]{1,64}$/u;

/** The lock name of a mark. `sequence` keeps it unique in its context, so that no mark ever waits for another. */
export function markName(mark: Omit<WriteMark, "clientId">, sequence: number): string {
  const { state, context, instance, label = "-", stores, since } = mark;
  const version = mark.build ?? "-";
  return [PREFIX, state, context, instance, sequence, label, stores, since, version].join(":");
}

// oxlint-disable-next-line eslint/complexity -- one check per part of the name
export function markFrom(name: string, clientId?: string): WriteMark | undefined {
  const [prefix, state, context, instance, , label, stores, since, version, ...rest] =
    name.split(":");
  if (
    prefix !== PREFIX ||
    rest.length > 0 ||
    (state !== "started" && state !== "waiting") ||
    (context !== "page" && context !== "sw") ||
    instance === undefined ||
    !diagnosticUuid.test(instance) ||
    stores === undefined ||
    !stores.split("+").every((store) => storeNames.has(store)) ||
    since === undefined ||
    !/^[0-9]{1,15}$/u.test(since)
  )
    return undefined;
  return {
    state,
    context,
    instance,
    stores,
    since: Number(since),
    ...(label !== undefined && code.test(label) && { label }),
    ...(version !== undefined && version !== "-" && build.test(version) && { build: version }),
    ...(clientId !== undefined && client.test(clientId) && { clientId }),
  };
}

/** Which write a mark is for: its context and its number there. */
function writeOf(name: string): string {
  return name.split(":").slice(2, 5).join(":");
}

/**
 * The marks every context of this origin holds now, oldest first. A context that stopped while its write started
 * holds both marks of that write: only `started` is listed.
 */
export async function loadWriteMarks(): Promise<WriteMark[]> {
  const locks = globalThis.navigator?.locks;
  if (locks === undefined) return [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new DOMException("lock query timed out", "TimeoutError"));
    }, QUERY_MS);
  });
  try {
    const { held = [] } = await Promise.race([locks.query(), late]);
    const marks = held.flatMap(({ name = "", clientId }) => {
      const mark = markFrom(name, clientId);
      return mark === undefined ? [] : [{ mark, write: writeOf(name) }];
    });
    const started = new Set(
      marks.filter(({ mark }) => mark.state === "started").map(({ write }) => write),
    );
    return marks
      .filter(({ mark, write }) => mark.state === "started" || !started.has(write))
      .map(({ mark }) => mark)
      .toSorted((a, b) => a.since - b.since);
  } finally {
    clearTimeout(timer);
  }
}

/** Who holds (started, and old or with a write waiting) and who has waited long enough to be listed. */
export function sortWriteMarks(marks: readonly WriteMark[], now: number) {
  const waiting = marks.filter(
    (mark) => mark.state === "waiting" && now - mark.since >= WAITING_MS,
  );
  const holders = marks.filter(
    (mark) => mark.state === "started" && (waiting.length > 0 || now - mark.since >= HOLDER_MS),
  );
  return { holders, waiting };
}
