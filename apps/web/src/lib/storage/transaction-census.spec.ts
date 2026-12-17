// t480: the census names each open transaction (mode, store names, age) and stays listen-only.
import { afterEach, expect, test } from "vite-plus/test";
import { diagnosticFields } from "./diagnostic-fields.ts";
import { DB_NAME, STORES, describePending, transactionCensus } from "./index.ts";
import { freshFactory, holdReadwrites, rawDb, tab } from "./test-support.ts";

afterEach(() => {
  // A census installed by a test wraps that test's stall; both go with it.
  Reflect.deleteProperty(globalThis, Symbol.for("rime.transaction-census"));
});

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function held() {
  const raw = await rawDb(tab(freshFactory()));
  const stall = holdReadwrites(DB_NAME);
  const census = transactionCensus();
  if (census === undefined) throw new Error("no census");
  return { raw, stall, census };
}

test("a held transaction is listed with its mode, its store names and its age", async () => {
  const { raw, stall, census } = await held();
  try {
    raw.transaction([STORES.meta, STORES.permissionLog], "readwrite");
    await sleep(60);
    const { transactions, rest } = census.pending(DB_NAME, 5);
    expect(rest).toBe(0);
    expect(transactions.map(({ mode, stores }) => ({ mode, stores }))).toEqual([
      { mode: "readwrite", stores: ["meta", "permission_log"] },
    ]);
    expect(transactions[0]?.ageMs).toBeGreaterThanOrEqual(50);
    expect(describePending(census, DB_NAME)).toMatch(/^-:rw:meta\+permission_log:\d+$/u);
    // One name, and a read, are described too.
    raw.transaction(STORES.approvalMailbox, "readonly");
    expect(
      census.pending(DB_NAME, 5).transactions.map(({ mode, stores }) => [mode, stores]),
    ).toEqual([
      ["readwrite", ["meta", "permission_log"]],
      ["readonly", ["approval_mailbox"]],
    ]);
  } finally {
    stall.restore();
  }
});

test("the list is oldest first, at most the limit, and counts the rest", async () => {
  const { raw, stall, census } = await held();
  try {
    raw.transaction([STORES.meta], "readwrite");
    await sleep(30);
    for (let index = 0; index < 6; index += 1)
      raw.transaction([STORES.approvalMailbox], "readwrite");
    expect(census.open(DB_NAME)).toBe(7);
    const { transactions, rest } = census.pending(DB_NAME, 5);
    expect(transactions).toHaveLength(5);
    expect(rest).toBe(2);
    expect(transactions[0]?.stores).toEqual(["meta"]);
    const ages = transactions.map(({ ageMs }) => ageMs);
    expect(ages).toEqual(ages.toSorted((a, b) => b - a));
    const text = String(describePending(census, DB_NAME));
    expect(text.split(",")).toHaveLength(6);
    expect(text).toMatch(/^-:rw:meta:\d+(,-:rw:approval_mailbox:\d+){4},rest=2$/u);
    expect(diagnosticFields({ txs: text })).toEqual({ txs: text });
  } finally {
    stall.restore();
  }
});

test("a failure of the census's own bookkeeping does not change the transaction", async () => {
  const { raw, stall, census } = await held();
  try {
    const unreadable = {
      [Symbol.iterator]() {
        throw new Error("cannot list the names");
      },
    };
    // The stall's transaction ignores its arguments, so the call itself succeeds.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- an argument the census cannot read
    const transaction = raw.transaction(unreadable as unknown as string[], "readwrite");
    expect(transaction.mode).toBe("readwrite");
    // Still counted (the event waits for it), with no names.
    expect(census.open(DB_NAME)).toBe(1);
    expect(
      census.pending(DB_NAME, 5).transactions.map(({ mode, stores }) => ({ mode, stores })),
    ).toEqual([{ mode: "readwrite", stores: [] }]);
    expect(describePending(census, DB_NAME)).toMatch(/^-:rw:-:\d+$/u);
    // A census that cannot answer is no row value, never an error.
    expect(describePending(undefined, DB_NAME)).toBeUndefined();
    expect(
      describePending(
        {
          ...census,
          pending() {
            throw new Error("broken");
          },
        },
        DB_NAME,
      ),
    ).toBeUndefined();
  } finally {
    stall.restore();
  }
});

/** A list of store names that fails once it has been read `throwAfter` times, and counts the reads. */
function listing(throwAfter: number) {
  let reads = 0;
  const names = [STORES.meta];
  Object.defineProperty(names, Symbol.iterator, {
    value() {
      reads += 1;
      if (reads > throwAfter) throw new Error("cannot list the names");
      return Array.prototype.values.call(this);
    },
  });
  return { names, reads: () => reads };
}

test("a transaction whose naming fails still leaves the census when it settles", async () => {
  const raw = await rawDb(tab(freshFactory()));
  // How often the database itself reads a list of store names, measured before the census wraps it.
  const measured = listing(Infinity);
  raw.transaction(measured.names, "readwrite");
  const own = measured.reads();
  const census = transactionCensus();
  try {
    // The database lists the names as it always did; only the census's own read fails.
    const failing = listing(own);
    const transaction = raw.transaction(failing.names, "readwrite");
    expect(failing.reads()).toBe(own + 1);
    expect(census?.open(DB_NAME)).toBe(1);
    expect(census?.pending(DB_NAME, 5).transactions[0]?.stores).toEqual([]);
    const settled = new Promise<void>((resolve) => {
      transaction.addEventListener("complete", () => {
        resolve();
      });
    });
    await settled;
    expect(census?.open(DB_NAME)).toBe(0);
    // Nothing waits for it any more.
    await expect(census?.idle(DB_NAME)).resolves.toBeUndefined();
  } finally {
    Reflect.deleteProperty(globalThis, Symbol.for("rime.transaction-census"));
  }
});

test("a row keeps only code names and numbers in txs", () => {
  const good = "job-fence:rw:meta+approval_mailbox:792870,-:ro:approval_mailbox:3100,rest=2";
  expect(diagnosticFields({ txs: good })).toEqual({ txs: good });
  expect(diagnosticFields({ txs: "-:ro:-:5" })).toEqual({ txs: "-:ro:-:5" });
  const url = "https://private.example/connect?token=hidden";
  for (const bad of [
    url,
    "-:rw:secret_store:5",
    "-:rw:meta:5:extra",
    "-:rw:meta:-5",
    "-:rw:meta:1.5",
    "-:xx:meta:5",
    "rw:meta:5",
    "Job:rw:meta:5",
    `${url}:rw:meta:5`,
    "job_fence:rw:meta:5",
    `${"a".repeat(41)}:rw:meta:5`,
    "rest=3",
    "-:rw:meta:5,rest=0",
    `${"-:rw:meta:5,".repeat(6)}rest=1`,
    "",
  ])
    expect(diagnosticFields({ txs: bad })).toEqual({});
  // Five listed entries are the most a row may name.
  const five = Array.from({ length: 5 }, () => "-:rw:meta:5").join(",");
  expect(diagnosticFields({ txs: five })).toEqual({ txs: five });
});
