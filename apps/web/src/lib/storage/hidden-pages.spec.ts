/* oxlint-disable typescript/no-unsafe-assignment -- the matchers of expect are any */
// t534 (M1): what a page leaves behind when it is hidden or replaced, and what the next start makes of it. The
// journey through the real pages is e2e/page-hidden.spec.ts.
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { HIDDEN_PAGES_KEY, HIDDEN_PAGES_LIMIT, startHiddenPages } from "./hidden-pages.ts";
import { DB_NAME, STORES, WorkerDiagnostics } from "./index.ts";
import { freshFactory, holdReadwrites, rawDb, tab } from "./test-support.ts";
import { labelled, transactionCensus } from "./transaction-census.ts";

const uuid = /^[0-9a-f-]{36}$/u;
let items: Map<string, string>;
let page: EventTarget;
const stops: (() => void)[] = [];

beforeEach(() => {
  items = new Map();
  page = new EventTarget();
  vi.stubGlobal("addEventListener", page.addEventListener.bind(page));
  vi.stubGlobal("removeEventListener", page.removeEventListener.bind(page));
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => {
      items.set(key, value);
    },
  });
});
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  vi.unstubAllGlobals();
  // A census installed by a test wraps that test's stall; both go with it.
  Reflect.deleteProperty(globalThis, Symbol.for("rime.transaction-census"));
});

function hide(persisted: boolean): void {
  page.dispatchEvent(Object.assign(new Event("pagehide"), { persisted }));
}

function stored(): unknown {
  return JSON.parse(items.get(HIDDEN_PAGES_KEY) ?? "[]");
}

test("a hidden page leaves its open transactions without their operation, and the next start copies them once", async () => {
  const db = tab(freshFactory());
  const raw = await rawDb(db);
  const stall = holdReadwrites(DB_NAME);
  try {
    const diagnostics = new WorkerDiagnostics(db);
    const doc = crypto.randomUUID();
    stops.push(startHiddenPages(doc, diagnostics));
    transactionCensus();
    labelled("job-fence", () => raw.transaction([STORES.meta, STORES.permissionLog], "readwrite"));
    for (let index = 0; index < 6; index += 1)
      raw.transaction([STORES.approvalMailbox], "readwrite");
    const before = Date.now();
    hide(true);

    const mailbox = "-:rw:approval_mailbox:\\d+";
    const fields = {
      doc,
      persisted: true,
      pending: 7,
      txs: expect.stringMatching(
        new RegExp(`^-:rw:meta\\+permission_log:\\d+(?:,${mailbox}){4},rest=2$`, "u"),
      ),
    };
    // `toEqual` on the whole entry: nothing else is written.
    expect(stored()).toEqual([
      { attempt: expect.stringMatching(uuid), at: expect.any(Number), ...fields },
    ]);

    stops.push(startHiddenPages(crypto.randomUUID(), diagnostics));
    await expect.poll(stored).toEqual([]);
    const rows = await diagnostics.read();
    expect(rows).toEqual([
      {
        event: "page-hidden",
        attempt: expect.stringMatching(uuid),
        at: expect.any(Number),
        ...fields,
      },
    ]);
    expect(rows[0]?.at).toBeGreaterThanOrEqual(before);
  } finally {
    stall.restore();
  }
});

test("only the newest pages are kept, and storage that fails never reaches the page", () => {
  const db = tab(freshFactory());
  const doc = crypto.randomUUID();
  stops.push(startHiddenPages(doc, new WorkerDiagnostics(db)));
  for (let index = 0; index < HIDDEN_PAGES_LIMIT + 3; index += 1) hide(index > 2);
  expect(stored()).toHaveLength(HIDDEN_PAGES_LIMIT);
  expect(stored()).not.toContainEqual(expect.objectContaining({ persisted: false }));

  // An error in the listener would fail this run as an unhandled one.
  const failed = vi.fn<() => never>(() => {
    throw new DOMException("full", "QuotaExceededError");
  });
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: failed });
  hide(false);
  expect(failed).toHaveBeenCalledOnce();
});
