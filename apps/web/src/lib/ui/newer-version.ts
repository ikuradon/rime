import { buildId } from "../storage/index.ts";
import { leaveFromPage } from "./sheet/leave-guard.ts";

/**
 * t548: a page that stayed in memory over a deployment. iOS brings it to the front without a load, so nothing else
 * would make the browser look for the new worker, and the page itself would keep its old code. After a return, and
 * then while it stays in front, such a page
 *
 * 1. asks the browser to look for a new worker (`registration.update()`), and
 * 2. loads itself anew when the server has other files and the user loses nothing: at a return, or at any time while
 *    the sync rules differ (then the old page can neither sign nor write).
 *
 * An old page with a new worker works until the two differ in something they share: their messages, or the database.
 * A page that meets a newer database can only fail. So without a difference of the rules the next return is soon
 * enough.
 */

/** A return can carry the address of a notice (1 s, `RETURN_WAIT_MS`), and the page checks the log. Both go first. */
export const LOOK_AFTER_MS = 3000;
/** A request waits 120 s at the server. A page in front that asks once a minute still updates in that time. */
export const ASK_EVERY_MS = 60_000;
/** Between two returns. Opening Rime has to update it also when it was in front a moment ago. */
export const ASK_AGAIN_MS = 10_000;
const FILES_TIMEOUT_MS = 5000;
/** The version this window already loaded itself anew for. It outlives the load, not the app. */
const TRIED = "rime.renewed-for";

/** The version of the files the server has now, when it is not this page's. Not without network. */
async function otherVersion(): Promise<string | undefined> {
  const own = buildId();
  if (own === undefined) return undefined;
  try {
    const response = await fetch("/_app/version.json", {
      cache: "no-store",
      signal: AbortSignal.timeout(FILES_TIMEOUT_MS),
    });
    const body: unknown = response.ok ? await response.json() : null;
    if (typeof body !== "object" || body === null || !("version" in body)) return undefined;
    const { version } = body;
    return typeof version === "string" && version !== own ? version : undefined;
  } catch {
    return undefined;
  }
}

/** True once for each version: a page that is still old after its load must not load again and again. */
function firstTry(version: string): boolean {
  try {
    if (sessionStorage.getItem(TRIED) === version) return false;
    sessionStorage.setItem(TRIED, version);
    return true;
  } catch {
    return false;
  }
}

/** `ask`, but not again within `gap`. */
function spaced(ask: () => Promise<void>): (gap: number) => void {
  let asked = 0;
  return (gap) => {
    // The clock of the device can be set back.
    if (Math.abs(Date.now() - asked) < gap) return;
    asked = Date.now();
    void ask();
  };
}

const inFront = (): boolean => document.visibilityState === "visible";

/** One run after `LOOK_AFTER_MS`, however often it is asked for. */
function later(run: () => Promise<void>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancel = (): void => {
    clearTimeout(timer);
    timer = undefined;
  };
  const start = (): void => {
    timer ??= setTimeout(() => {
      timer = undefined;
      void run();
    }, LOOK_AFTER_MS);
  };
  return { start, cancel };
}

export interface NewerVersionOptions {
  /** Ask the browser to look for a new worker. */
  ask: () => Promise<void>;
  /** The sync rules of the server differ from this version's: nothing can be signed or written here. */
  stopped: () => boolean;
  /** A decision, a kit or an enrolment is under way: the worker is not replaced under it, unless `stopped`. */
  underWay: () => boolean;
  /** The user would lose something with a load, or a request is about to open. */
  busy: () => boolean;
  reload?: () => void;
}

export function followNewerVersion({
  ask,
  stopped,
  underWay,
  busy,
  reload = () => {
    location.reload();
  },
}: NewerVersionOptions) {
  let returned = false;
  let ended = false;
  const askSpaced = spaced(ask);
  const free = (): boolean => !ended && inFront() && !busy();

  const check = later(async () => {
    const afterReturn = returned;
    returned = false;
    if (stopped() || !underWay()) askSpaced(afterReturn ? ASK_AGAIN_MS : ASK_EVERY_MS);
    if (!(afterReturn || stopped()) || !free()) return;
    const version = await otherVersion();
    // The user may have started something meanwhile.
    if (version !== undefined && free() && firstTry(version)) leaveFromPage(reload);
  });
  const look = (): void => {
    if (!ended && inFront()) check.start();
  };
  /** A timer from before the page was hidden must not run at the moment of the return. */
  const turned = (): void => {
    check.cancel();
    returned = inFront();
    look();
  };
  document.addEventListener("visibilitychange", turned);
  return {
    /** Called again and again while the page is in front. */
    look,
    stop(): void {
      ended = true;
      check.cancel();
      document.removeEventListener("visibilitychange", turned);
    },
  };
}
