import { expect, test } from "vite-plus/test";
import { ApiFailure } from "../api/index.ts";
import { createBunkerUri } from "./bunker-uri.ts";
import type { SignerOptions } from "./index.ts";

const relay = "wss://rime.example/relay";
const secret = "5".repeat(64);
const ticket = "a".repeat(64);

function making(request: () => Promise<unknown>) {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- what making a URI uses of the signer
  const options = {
    api: { server: () => Promise.resolve({ relay_url: relay }), request, now: () => 1 },
    log: {
      issueBunkerSecret: () => Promise.resolve({ result: "appended", secret }),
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
