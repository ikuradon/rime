import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { RegistrationBusy, type Connection } from "../storage/index.ts";
import { freshFactory, tab } from "../storage/test-support.ts";
import { describeError } from "./messages.ts";
import { NOT_STARTED_TEXT, NotStarted, startRegistration } from "./not-started.ts";

const claim = { kind: "account", origin: "https://rime.example", expected: null } as const;
let db: Connection;

beforeEach(() => {
  db = tab(freshFactory());
});
afterEach(() => {
  vi.restoreAllMocks();
});

/** The browser ends the write of the claim, as iOS does to an app in the background. */
function endedByTheBrowser(name: string): void {
  vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(() => {
    throw new DOMException("ended", name);
  });
}

test.each(["AbortError", "UnknownError"])(
  "a claim that the browser ended (%s) did not start, and the next one does",
  async (name) => {
    endedByTheBrowser(name);
    const failure = await startRegistration(db, claim).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(NotStarted);
    expect(describeError(failure)).toBe(NOT_STARTED_TEXT);
    vi.restoreAllMocks();
    const lease = await startRegistration(db, claim);
    await expect(startRegistration(db, claim)).rejects.toBeInstanceOf(RegistrationBusy);
    await lease.end();
  },
);

test("a start that the user stopped keeps its own reason", async () => {
  const stop = AbortSignal.abort();
  const failure = await startRegistration(db, { ...claim, signal: stop }).catch(
    (error: unknown) => error,
  );
  expect(failure).toHaveProperty("name", "AbortError");
});
