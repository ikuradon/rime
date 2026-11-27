// oxlint-disable eslint/max-classes-per-file, eslint/max-lines-per-function, typescript/no-unsafe-type-assertion -- a small single-file CLI
// iPhone 実機試験用の NIP-46 クライアント（docs/iphone-rime.md）。
//
// PC 側で「署名を頼む側」を務める。Rime の bunker:// に接続し、sign_event を送り、返ってきた署名を
// nostr-tools（Rime とは別の実装）で検証して、かかった時間を表示する。新しい依存はない。
//
//   node tools/nip46-probe.ts connect <bunker://…> [--relay ws://…] [--state FILE]
//   node tools/nip46-probe.ts sign [--kind 1] [--content TEXT] [--delay SEC] [--timeout SEC] [--relay ws://…] [--state FILE]
//
// 終了コード: 0 = 署名が届き検証できた、2 = 引数の誤り、3 = 署名は届いたが検証に失敗、
// 4 = 時間切れ・拒否・接続の失敗。

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";

import { BunkerSigner, parseBunkerInput, type BunkerPointer } from "nostr-tools/nip46";
import { SimplePool, type SubscribeManyParams } from "nostr-tools/pool";
import { generateSecretKey, getPublicKey, verifyEvent, type EventTemplate } from "nostr-tools/pure";

const EXIT = { usage: 2, invalid: 3, failed: 4 } as const;
// connect は iPhone での承認を待つ。クライアントは最大 120 秒待つ（設計の決定）ので、それより少し長く。
const CONNECT_WAIT_MS = 130_000;
const DEFAULT_STATE = ".probe/nip46-client.json";

interface State {
  clientSecretKey: string;
  remoteSignerPubkey: string;
  relays: string[];
  /** 最初に署名が届いたときの公開鍵。Rime のホームに出る npub と見比べる。 */
  userPubkey?: string;
}

class UsageError extends Error {}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    relay: { type: "string", multiple: true },
    state: { type: "string", default: DEFAULT_STATE },
    kind: { type: "string", default: "1" },
    content: { type: "string", default: "rime iphone probe" },
    delay: { type: "string", default: "0" },
    timeout: { type: "string", default: "60" },
  },
});

function out(line: string): void {
  process.stdout.write(`${line}\n`);
}

function stamp(): string {
  return new Date().toISOString();
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function fromHex(text: string): Uint8Array {
  const bytes = text.match(/.{2}/gu)?.map((pair) => Number.parseInt(pair, 16));
  if (bytes === undefined || bytes.length !== 32 || bytes.some((byte) => Number.isNaN(byte))) {
    throw new UsageError("the state file has a malformed key");
  }
  return Uint8Array.from(bytes);
}

function seconds(text: string, name: string): number {
  const value = Number(text);
  if (!Number.isFinite(value) || value < 0) throw new UsageError(`--${name} must be seconds`);
  return value;
}

/** 最初の EOSE（Relay の購読が有効になった合図）まで、最初の要求を送らないための pool。 */
class ReadyPool extends SimplePool {
  ready = Promise.withResolvers<void>();

  override subscribe(...args: Parameters<SimplePool["subscribe"]>) {
    const [relays, filter, params] = args;
    const wrapped: SubscribeManyParams = {
      ...params,
      oneose: () => {
        params.oneose?.();
        this.ready.resolve();
      },
    };
    return super.subscribe(relays, filter, wrapped);
  }
}

function session(
  pointer: BunkerPointer,
  secretKey: Uint8Array,
  timeoutMs: number,
): { signer: BunkerSigner; pool: ReadyPool } {
  const pool = new ReadyPool({ enablePing: false });
  const signer = BunkerSigner.fromBunker(secretKey, pointer, {
    pool,
    timeout: timeoutMs,
    // Rime は auth_url を出さない。出たら仕様と違うので、そのまま知らせる。
    onauth: (url) => {
      out(`${stamp()} UNEXPECTED auth_url received (Rime should not send one): ${url}`);
    },
  });
  return { signer, pool };
}

async function waitReady(pool: ReadyPool): Promise<void> {
  await Promise.race([
    pool.ready.promise,
    new Promise<never>((_, reject) => {
      setTimeout(() => {
        reject(new Error("the relay did not answer the subscription within 15 s"));
      }, 15_000);
    }),
  ]);
}

function saveState(path: string, state: State): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
}

function loadState(path: string): State {
  if (!existsSync(path)) throw new UsageError(`no state at ${path}; run "connect" first`);
  return JSON.parse(readFileSync(path, "utf8")) as State;
}

async function connect(
  uri: string,
  relays: string[] | undefined,
  statePath: string,
): Promise<void> {
  const parsed = await parseBunkerInput(uri);
  if (parsed === null) throw new UsageError("not a bunker:// URI");
  const pointer: BunkerPointer = { ...parsed, relays: relays ?? parsed.relays };
  out(`${stamp()} signer ${pointer.pubkey}`);
  out(`${stamp()} relays ${pointer.relays.join(", ")}`);
  const secretKey = generateSecretKey();
  const { signer, pool } = session(pointer, secretKey, CONNECT_WAIT_MS);
  try {
    await waitReady(pool);
    out(`${stamp()} connect sent; approve on the iPhone confirmation page (waits up to 120 s)`);
    const start = performance.now();
    await signer.connect();
    out(`${stamp()} connected in ${Math.round(performance.now() - start)} ms`);
    // get_public_key は送らない（別の要求なので、もう 1 回 Push が要る）。公開鍵は最初の sign で分かる。
    // secret は一回しか使えない。保存しない（以降の署名は connect せずに送る）。
    saveState(statePath, {
      clientSecretKey: toHex(secretKey),
      remoteSignerPubkey: pointer.pubkey,
      relays: pointer.relays,
    });
    out(`${stamp()} saved client key to ${statePath} (keep it private; delete it after the test)`);
  } finally {
    await signer.close();
    pool.destroy();
  }
}

async function sign(args: {
  kind: number;
  content: string;
  delaySeconds: number;
  timeoutSeconds: number;
  relays: string[] | undefined;
  statePath: string;
}): Promise<boolean> {
  const state = loadState(args.statePath);
  const pointer: BunkerPointer = {
    pubkey: state.remoteSignerPubkey,
    relays: args.relays ?? state.relays,
    secret: null,
  };
  const secretKey = fromHex(state.clientSecretKey);
  out(`${stamp()} client ${getPublicKey(secretKey)} -> signer ${pointer.pubkey}`);
  const { signer, pool } = session(pointer, secretKey, args.timeoutSeconds * 1000);
  try {
    await waitReady(pool);
    for (let left = Math.ceil(args.delaySeconds); left > 0; left -= 1) {
      out(`${stamp()} sending in ${left} s (lock the iPhone now; do not touch it afterwards)`);
      // oxlint-disable-next-line eslint/no-await-in-loop -- a countdown
      await new Promise((done) => {
        setTimeout(done, 1000);
      });
    }
    const draft: EventTemplate = {
      kind: args.kind,
      created_at: Math.floor(Date.now() / 1000),
      tags: [],
      content: args.content,
    };
    const sentAt = Date.now();
    const start = performance.now();
    out(`${stamp()} sign_event kind ${args.kind} sent (timeout ${args.timeoutSeconds} s)`);
    const event = await signer.signEvent(draft);
    const elapsed = Math.round(performance.now() - start);
    out(
      `${stamp()} response received after ${elapsed} ms (sent at ${new Date(sentAt).toISOString()})`,
    );
    const valid = verifyEvent(event);
    // 最初の署名で公開鍵を覚え、以降は同じ鍵で署名されることを確かめる。
    const sameKey = state.userPubkey === undefined || event.pubkey === state.userPubkey;
    if (valid && state.userPubkey === undefined) {
      saveState(args.statePath, { ...state, userPubkey: event.pubkey });
    }
    const sameBody =
      event.kind === draft.kind &&
      event.content === draft.content &&
      event.created_at === draft.created_at;
    out(`  id        ${event.id}`);
    out(
      `  pubkey    ${event.pubkey} (${state.userPubkey === undefined ? "first signature; recorded as the account key" : sameKey ? "same as the first signature" : "DIFFERENT from the first signature"})`,
    );
    out(`  signature ${valid ? "VALID (verified with nostr-tools)" : "INVALID"}`);
    out(`  content   ${sameBody ? "unchanged" : "CHANGED by the signer"}`);
    return valid && sameKey && sameBody;
  } finally {
    await signer.close();
    pool.destroy();
  }
}

async function main(): Promise<number> {
  const [command, uri] = positionals;
  const statePath = resolve(values.state);
  if (command === "connect" && uri !== undefined) {
    await connect(uri, values.relay, statePath);
    return 0;
  }
  if (command === "sign") {
    const kind = Number(values.kind);
    if (!Number.isInteger(kind) || kind < 0 || kind > 65_535)
      throw new UsageError("--kind is 0-65535");
    const ok = await sign({
      kind,
      content: values.content,
      delaySeconds: seconds(values.delay, "delay"),
      timeoutSeconds: seconds(values.timeout, "timeout"),
      relays: values.relay,
      statePath,
    });
    return ok ? 0 : EXIT.invalid;
  }
  throw new UsageError(
    "usage: nip46-probe.ts connect <bunker://…> | sign [--kind N --delay SEC --timeout SEC]",
  );
}

try {
  process.exitCode = await main();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof UsageError) {
    process.stderr.write(`${message}\n`);
    process.exitCode = EXIT.usage;
  } else {
    // サーバの拒否（method_not_permitted など）も、時間切れも、ここに来る。
    out(`${stamp()} FAILED: ${message}`);
    process.exitCode = EXIT.failed;
  }
}
