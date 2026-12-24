/**
 * t568: a page whose files could not be loaded. The open document remembers a failed `import()`, so the page fails
 * again after the connection is back, and only a load of the document helps. An installed app on iOS has no button for
 * that, and a load without a connection would replace Rime with an error page of the system. So the error page
 * (`routes/+error.svelte`)
 *
 * 1. asks for the HTML of Rime first, and loads the document anew only when that has arrived, and
 * 2. does so by itself at most `RELOADS` times in an hour, `RELOAD_GAP_MS` apart. The mark is in `localStorage`, so the
 *    number holds for every start of the page, by iOS too. Without the mark there is no automatic load.
 *
 * It asks only while Rime is in front: at once, after a return and at `online`, then every `CHECK_MS`, and after
 * `QUICK_CHECKS` answers every `SLOW_CHECK_MS`. An error of the server is not Rime's HTML, so it loads nothing. Once the
 * automatic loads are used up it goes on asking, so that the page can say whether the button helps now.
 */
export const RELOADS = 3;
export const RELOAD_GAP_MS = 60_000;
const HOUR_MS = 3_600_000;
export const CHECK_MS = 5000;
export const QUICK_CHECKS = 12;
export const SLOW_CHECK_MS = 30_000;
const ANSWER_MS = 5000;
const MARK = "rime.reopened-at";

const LOAD_FAILURES = [
  // Chromium
  /^Failed to fetch dynamically imported module/u,
  // WebKit, and WebKit when something else than the file was answered
  /^Importing a module script failed/u,
  /is not a valid JavaScript MIME type/u,
  // Firefox
  /^error loading dynamically imported module/u,
  // Vite, for the styles of a page
  /^Unable to preload CSS for /u,
];

/** The files of a page did not arrive. An error inside a page that did arrive has another text. */
export function isLoadFailure(error: unknown): boolean {
  return error instanceof Error && LOAD_FAILURES.some((text) => text.test(error.message));
}

/** The server gives out Rime's HTML now. Not an error page, and not the page of a network that asks for a login. */
export async function rimeAnswers(): Promise<boolean> {
  try {
    const response = await fetch("/", {
      cache: "no-store",
      signal: AbortSignal.timeout(ANSWER_MS),
    });
    return response.ok && (await response.text()).includes("/_app/immutable/");
  } catch {
    return false;
  }
}

/** When Rime loaded itself anew in the last hour. Undefined without `localStorage`. */
function reloads(): number[] | undefined {
  try {
    const marked = (localStorage.getItem(MARK) ?? "").split(" ").map(Number);
    // The clock of the device can be set back.
    return marked.filter((at) => at > 0 && Math.abs(Date.now() - at) < HOUR_MS);
  } catch {
    return undefined;
  }
}

/** Rime does not load itself anew any more in this hour. */
export function reloadsUsedUp(): boolean {
  return (reloads()?.length ?? RELOADS) >= RELOADS;
}

function mayReload(): boolean {
  return (
    !reloadsUsedUp() &&
    reloads()?.every((at) => Math.abs(Date.now() - at) >= RELOAD_GAP_MS) === true
  );
}

function markReload(): boolean {
  try {
    localStorage.setItem(MARK, [...(reloads() ?? []), Date.now()].join(" "));
    return true;
  } catch {
    return false;
  }
}

/**
 * Loads the document anew when the server answers. `kept`: the user would lose something with it. `tell`: whether the
 * server answers, while only the button loads anew.
 */
export function reopenWhenBack(
  kept: () => boolean,
  reload: () => void,
  tell: (answers: boolean) => void,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let checks = 0;
  let asking = false;
  let ended = false;
  const free = (): boolean => document.visibilityState === "visible" && !kept();

  async function check(): Promise<void> {
    if (ended || asking) return;
    clearTimeout(timer);
    if (free() && (mayReload() || reloadsUsedUp())) {
      asking = true;
      checks += 1;
      const answers = await rimeAnswers();
      asking = false;
      if (ended) return;
      // The user may have left meanwhile.
      if (answers && free() && mayReload() && markReload()) {
        reload();
        return;
      }
      if (reloadsUsedUp()) tell(answers);
    }
    timer = setTimeout(() => void check(), checks < QUICK_CHECKS ? CHECK_MS : SLOW_CHECK_MS);
  }
  const again = (): void => {
    if (document.visibilityState !== "visible") return;
    checks = 0;
    void check();
  };
  document.addEventListener("visibilitychange", again);
  globalThis.addEventListener("online", again);
  again();
  return (): void => {
    ended = true;
    clearTimeout(timer);
    document.removeEventListener("visibilitychange", again);
    globalThis.removeEventListener("online", again);
  };
}
