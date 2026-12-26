import { afterEach, expect, test, vi } from "vite-plus/test";
import { ApiFailure } from "../api/index.ts";
import { bunkerClock, bunkerDeadline } from "../sync/bunker.ts";
import { bunkerStatus } from "../ui/bunker-status.ts";
import { createBunkerUri } from "./bunker-uri.ts";
import type { SignerOptions } from "./index.ts";

const relay = "wss://rime.example/relay";
const secret = "5".repeat(64);
const ticket = "a".repeat(64);

function making(
  request: () => Promise<unknown>,
  issueBunkerSecret = () => Promise.resolve({ result: "appended", secret }),
) {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- what making a URI uses of the signer
  const options = {
    api: { server: () => Promise.resolve({ relay_url: relay }), request, now: () => 1 },
    log: {
      issueBunkerSecret,
      catchUp: () => Promise.resolve({ result: "current", snapshot: {} }),
    },
    signerKey: "b".repeat(64),
  } as unknown as SignerOptions;
  return createBunkerUri(options);
}

const relayOf = (uri: string) => new URL(uri).searchParams.getAll("relay");

test("the relay address of a new URI carries the ticket, and is plain for a server that has none", async () => {
  expect(relayOf(await making(() => Promise.resolve({ ticket })))).toEqual([
    `${relay}?t=${ticket}`,
  ]);
  expect(relayOf(await making(() => Promise.reject(new ApiFailure("not_found", 404))))).toEqual([
    relay,
  ]);
});

test("without an answer about the ticket no URI is made, and the earlier one stays valid", async () => {
  // A new secret would end the earlier URI.
  const issue = vi.fn<() => Promise<{ result: string; secret: string }>>();
  for (const request of [
    () => Promise.reject(new ApiFailure("network")),
    () => Promise.resolve({ ticket: "short" }),
  ])
    // oxlint-disable-next-line eslint/no-await-in-loop -- one URI at a time
    await expect(making(request, issue)).rejects.toBeInstanceOf(ApiFailure);
  expect(issue).not.toHaveBeenCalled();
});

afterEach(() => {
  vi.useRealTimers();
});

const seconds = () => Math.floor(Date.now() / 1000);
const minutes = 60;

type Step = "read" | "ticket" | "secret";

interface Trouble {
  /** The clocks go on by so many seconds before this step. Steps of a kind count from 1. */
  sleep?: [Step, number, number];
  /** This fetch of a ticket fails. */
  refused?: number;
  /** Another device wrote to the log first, so the secret needs a second attempt. */
  behind?: boolean;
}

/** A server with real tickets and a log that holds the secret "earlier". Apart from `sleep` the clocks stand still. */
// oxlint-disable-next-line eslint/max-lines-per-function -- the server, the log and the sheet share one clock
function world({ sleep, refused, behind = false }: Trouble) {
  vi.useFakeTimers({ toFake: ["Date"], now: 1_800_000_000_000 });
  const counts = { read: 0, ticket: 0, secret: 0 };
  const step = async (kind: Step) => {
    await Promise.resolve();
    counts[kind] += 1;
    if (kind === sleep?.[0] && counts[kind] === sleep[1])
      vi.setSystemTime(Date.now() + sleep[2] * 1000);
    if (kind === "ticket" && counts.ticket === refused) throw new ApiFailure("network");
  };
  const api = {
    now: seconds,
    server: () => Promise.resolve({ relay_url: relay, server_time: seconds() }),
    request: async () => {
      await step("ticket");
      const end = seconds() + 20 * minutes;
      return { ticket: end.toString(16).padStart(16, "0") + "c".repeat(48) };
    },
  };
  const grant = (name: string) => ({
    secret: name,
    expiresAt: seconds() + 10 * minutes,
    permissions: { signKinds: [], crypto: [] },
    author: "",
  });
  const state: { bunker?: ReturnType<typeof grant> } = { bunker: grant("earlier") };
  const log = {
    catchUp: async () => {
      await step("read");
      return { result: "current", snapshot: { bunker: state.bunker } };
    },
    issueBunkerSecret: async () => {
      await step("secret");
      const expiresAt = bunkerDeadline(api, await api.server());
      if (behind && counts.secret === 1) return { result: "behind" };
      state.bunker = { ...grant(secret), expiresAt };
      return { result: "appended", secret };
    },
    cancelBunkerSecret: () => {
      delete state.bunker;
      return Promise.resolve({ result: "appended" });
    },
  };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- what making a URI uses of the signer
  const options = { api, log, signerKey: "b".repeat(64) } as unknown as SignerOptions;
  /** What the sheet shows for the URI, and for how long the relay takes its ticket. */
  const shown = (uri: string) => {
    const end = String(new URL(relayOf(uri)[0] ?? "").searchParams.get("t")).slice(0, 16);
    return {
      countdown: bunkerStatus(state, secret, bunkerClock(api)),
      ticket: Number.parseInt(end, 16) - seconds(),
    };
  };
  return { state, shown, make: () => createBunkerUri(options, { signKinds: [], crypto: [] }) };
}

test.each<[string, Trouble]>([
  ["the first read of the log waits for 15 minutes", { sleep: ["read", 1, 15 * minutes] }],
  ["the first read of the log waits for 20 minutes", { sleep: ["read", 1, 20 * minutes + 1] }],
  ["the log moved on, its next read waits", { behind: true, sleep: ["read", 2, 20 * minutes + 1] }],
  ["a wait between ticket and secret", { sleep: ["secret", 1, 20 * minutes + 1] }],
  ["the same in a later attempt", { behind: true, sleep: ["secret", 2, 15 * minutes] }],
])("the ticket outlives the countdown of the URI: %s", async (_, trouble) => {
  const { shown, make } = world(trouble);
  const { countdown, ticket: left } = shown(await make());
  expect(countdown).toMatchObject({ kind: "waiting", remaining: 10 * minutes });
  expect(left).toBeGreaterThanOrEqual(10 * minutes);
});

test.each<Trouble>([{ refused: 1 }, { behind: true, refused: 2 }])(
  "without an answer about the ticket there is no new URI, and the earlier one stays valid: %o",
  async (trouble) => {
    const { state, make } = world(trouble);
    await expect(make()).rejects.toMatchObject({ code: "network" });
    expect(state.bunker?.secret).toBe("earlier");
  },
);

test("a new secret that outlives its ticket ends when no other ticket can be fetched", async () => {
  const { state, make } = world({ sleep: ["secret", 1, 20 * minutes + 1], refused: 2 });
  await expect(make()).rejects.toMatchObject({ code: "network" });
  expect(state.bunker).toBeUndefined();
});
