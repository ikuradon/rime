import { expect, test, vi } from "vite-plus/test";
import { ApiFailure } from "../api/index.ts";
import { createBunkerUri } from "./bunker-uri.ts";
import type { SignerOptions } from "./index.ts";

const relay = "wss://rime.example/relay";
const secret = "5".repeat(64);
const ticket = "a".repeat(64);

function making(request: () => Promise<unknown>) {
  const issueBunkerSecret = vi.fn<() => Promise<unknown>>(() =>
    Promise.resolve({ result: "appended", secret }),
  );
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- what making a URI uses of the signer
  const options = {
    api: { server: () => Promise.resolve({ relay_url: relay }), request, now: () => 1 },
    log: { issueBunkerSecret, catchUp: () => Promise.resolve({ result: "current", snapshot: {} }) },
    signerKey: "b".repeat(64),
  } as unknown as SignerOptions;
  return { issueBunkerSecret, uri: () => createBunkerUri(options) };
}

const relayOf = (uri: string) => new URL(uri).searchParams.getAll("relay");

test("the relay address of a new URI carries the ticket, and is plain for a server that has none", async () => {
  expect(relayOf(await making(() => Promise.resolve({ ticket })).uri())).toEqual([
    `${relay}?t=${ticket}`,
  ]);
  const older = making(() => Promise.reject(new ApiFailure("not_found", 404)));
  expect(relayOf(await older.uri())).toEqual([relay]);
});

test("without an answer about the ticket there is no URI, and the earlier URI stays valid", async () => {
  for (const reply of [
    () => Promise.reject(new ApiFailure("network")),
    () => Promise.resolve({ ticket: "x" }),
  ]) {
    const { uri, issueBunkerSecret } = making(reply);
    // oxlint-disable-next-line eslint/no-await-in-loop -- one case after the other
    await expect(uri()).rejects.toBeInstanceOf(ApiFailure);
    expect(issueBunkerSecret).not.toHaveBeenCalled();
  }
});
