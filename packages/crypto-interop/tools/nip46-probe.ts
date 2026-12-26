// oxlint-disable eslint/max-classes-per-file, eslint/max-lines, eslint/max-lines-per-function, typescript/no-unsafe-type-assertion -- a small single-file CLI
// iPhone 実機試験用の NIP-46 クライアント（docs/iphone-rime.md）。
//
// PC 側で「署名を頼む側」を務める。Rime の bunker:// に接続し、sign_event を送り、返ってきた署名を
// nostr-tools（Rime とは別の実装）で検証して、かかった時間を表示する。新しい依存はない。
//
//   printf '%s' "$BUNKER" | node tools/nip46-probe.ts connect [--relay ws://…] [--state FILE]
//   node tools/nip46-probe.ts sign [--kind 1] [--content TEXT] [--delay SEC] [--timeout SEC]
//        [--expect-pubkey HEX] [--relay ws://…] [--state FILE]
//
// connect で --relay を使うときは、URI の Relay のアドレスにある券（`?t=…`）も付ける。券がないと Relay に断られる。
//
// bunker:// の URI には一回限りの secret が入る。コマンドの引数やシェルの履歴に残さないよう、
// 標準入力から読む（`read -rs BUNKER` で画面に出さずに受け取れる）。出力には URI・secret・相手由来の
// 文言をそのまま出さない（固定の文言か既知のコードだけ）。
//
// 終了コード: 0 = 署名が届き検証できた、2 = 引数の誤り、3 = 署名は届いたが検証に失敗、
// 4 = 時間切れ・拒否・接続の失敗。

import { randomBytes } from "node:crypto";
import {
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  readSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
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
  /** 署名が届いた最初の公開鍵（`--expect-pubkey` があれば、一致したときだけ）。以降はこれと照合する。 */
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
    "expect-pubkey": { type: "string" },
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
    onauth: () => {
      out(
        `${stamp()} UNEXPECTED auth_url received (Rime should not send one; the URL is not shown)`,
      );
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

/** 鍵は書き始めから 0600 の新しいファイルに入れ、完成してから置き換える（既存の公開ファイルに値を書かない）。 */
function saveState(path: string, state: State, mode: "create" | "update"): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = join(dirname(path), `.tmp-${randomBytes(6).toString("hex")}`);
  writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  if (mode === "update") {
    renameSync(temporary, path);
    return;
  }
  // 初回は排他的に公開する（同じ state への並行した connect が、先の鍵を上書きしない）。
  try {
    linkSync(temporary, path);
  } catch {
    throw new UsageError(
      "the client key file appeared while connecting (another connect?). This connection was not saved; delete the file and start over.",
    );
  } finally {
    unlinkSync(temporary);
  }
}

/** 依存ライブラリは Relay の NOTICE・例外・URL を console に書く。出力は自前の固定文言だけにする。 */
for (const name of ["debug", "log", "info", "warn", "error"] as const) {
  console[name] = () => {};
}

/** 試験で使う Relay の形だけを受ける: wss://（ローカルの試験だけ ws://127.x）、認証情報・ハッシュなし、クエリは券（`t`）だけ。 */
function checkRelays(relays: string[]): string[] {
  for (const relay of relays) {
    let url: URL;
    try {
      url = new URL(relay);
    } catch {
      throw new UsageError("a relay URL is not valid (the value is not shown)");
    }
    const local = url.protocol === "ws:" && /^127(?:\.\d{1,3}){3}$/u.test(url.hostname);
    if (
      (url.protocol !== "wss:" && !local) ||
      url.username !== "" ||
      url.password !== "" ||
      [...url.searchParams.keys()].some((name) => name !== "t") ||
      url.hash !== ""
    ) {
      throw new UsageError(
        "a relay URL must be wss:// (or ws://127.x for a local rehearsal) with no credentials, no fragment and no query but the ticket (the value is not shown)",
      );
    }
  }
  return relays;
}

const BAD_SIGNATURE =
  "the signer returned an improperly signed event (signature verification FAILED)";

/** 既存の鍵を黙って壊さない。置き換えるときは利用者が消してから。 */
function refuseExisting(path: string): void {
  if (existsSync(path)) {
    throw new UsageError(
      `${path} already exists (a client key from an earlier run). Delete it first to start over.`,
    );
  }
}

function readStdin(): string {
  const chunks: Buffer[] = [];
  const buffer = Buffer.alloc(4096);
  for (;;) {
    let count = 0;
    try {
      count = readSync(0, buffer, 0, buffer.length, null);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EOF") break;
      throw error;
    }
    if (count === 0) break;
    chunks.push(Buffer.from(buffer.subarray(0, count)));
    if (chunks.length > 16) throw new UsageError("the input is too long for a bunker URI");
  }
  return Buffer.concat(chunks).toString("utf8").trim();
}

const KNOWN_REASONS = new Set([
  "kind_not_permitted",
  "method_not_permitted",
  "not_connected",
  "blocked",
  "secret_used",
  "secret_invalid",
  "rejected",
  "reserved_kind",
  "unsupported",
]);

/** 相手・ライブラリ由来の文言は、既知のコードか時間切れの形だけを通す。 */
function describeFailure(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  if (KNOWN_REASONS.has(message)) return message;
  if (/^nostr-tools\/nip46: timeout after \d+ms waiting for "[a-z_]+"$/u.test(message)) {
    return message;
  }
  if (message.startsWith("event returned from bunker is improperly signed")) return BAD_SIGNATURE;
  if (message === "the relay did not answer the subscription within 15 s") return message;
  return "unexpected error (details withheld)";
}

function loadState(path: string): State {
  if (!existsSync(path)) throw new UsageError(`no state at ${path}; run "connect" first`);
  return JSON.parse(readFileSync(path, "utf8")) as State;
}

function relayHosts(relays: string[]): string {
  return relays
    .map((relay) => {
      try {
        return new URL(relay).host;
      } catch {
        return "(unreadable)";
      }
    })
    .join(", ");
}

async function connect(
  uri: string,
  relays: string[] | undefined,
  statePath: string,
): Promise<void> {
  refuseExisting(statePath);
  const parsed = await parseBunkerInput(uri);
  if (parsed === null) throw new UsageError("not a bunker:// URI");
  const pointer: BunkerPointer = { ...parsed, relays: checkRelays(relays ?? parsed.relays) };
  out(`${stamp()} signer ${pointer.pubkey}`);
  out(`${stamp()} relay host ${relayHosts(pointer.relays)}`);
  const secretKey = generateSecretKey();
  const { signer, pool } = session(pointer, secretKey, CONNECT_WAIT_MS);
  try {
    await waitReady(pool);
    out(`${stamp()} connect sent; waiting up to 120 s (a legacy build asks on the iPhone)`);
    const start = performance.now();
    await signer.connect();
    out(`${stamp()} connected in ${Math.round(performance.now() - start)} ms`);
    // get_public_key は送らない（別の要求なので、もう 1 回 Push が要る）。公開鍵は最初の sign で分かる。
    // secret は一回しか使えない。保存しない（以降の署名は connect せずに送る）。
    saveState(
      statePath,
      {
        clientSecretKey: toHex(secretKey),
        remoteSignerPubkey: pointer.pubkey,
        relays: pointer.relays,
      },
      "create",
    );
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
  expectPubkey: string | undefined;
}): Promise<boolean> {
  const state = loadState(args.statePath);
  const pointer: BunkerPointer = {
    pubkey: state.remoteSignerPubkey,
    relays: checkRelays(args.relays ?? state.relays),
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
    // 期待する公開鍵（--expect-pubkey か、最初の署名で覚えた鍵）と照合する。
    const expected = args.expectPubkey ?? state.userPubkey;
    const sameKey = expected === undefined || event.pubkey === expected;
    const sameBody =
      event.kind === draft.kind &&
      event.content === draft.content &&
      event.created_at === draft.created_at &&
      JSON.stringify(event.tags) === JSON.stringify(draft.tags);
    // 初回の保存は、署名・本文・鍵の照合がすべて通ってから。
    if (valid && sameKey && sameBody && state.userPubkey === undefined) {
      saveState(args.statePath, { ...state, userPubkey: event.pubkey }, "update");
    }
    out(`  id        ${event.id}`);
    out(
      `  pubkey    ${event.pubkey} (${expected === undefined ? "first signature; recorded as the account key" : sameKey ? (args.expectPubkey === undefined ? "same as the first signature" : "matches --expect-pubkey") : "DIFFERENT from the expected key"})`,
    );
    out(`  signature ${valid ? "VALID (verified with nostr-tools)" : "INVALID"}`);
    out(`  content   ${sameBody ? "unchanged" : "CHANGED by the signer"}`);
    return valid && sameKey && sameBody;
  } finally {
    await signer.close();
    pool.destroy();
  }
}

function expectPubkey(text: string | undefined): string | undefined {
  if (text === undefined) return undefined;
  if (!/^[0-9a-f]{64}$/u.test(text)) throw new UsageError("--expect-pubkey is 64 hex characters");
  return text;
}

async function main(): Promise<number> {
  const [command, extra] = positionals;
  const statePath = resolve(values.state);
  if (command === "connect") {
    if (extra !== undefined) {
      throw new UsageError(
        "do not pass the bunker URI as an argument (it stays in the shell history); pipe it to stdin",
      );
    }
    await connect(readStdin(), values.relay, statePath);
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
      expectPubkey: expectPubkey(values["expect-pubkey"]),
    });
    return ok ? 0 : EXIT.invalid;
  }
  throw new UsageError(
    'usage: printf %s "$BUNKER" | nip46-probe.ts connect | nip46-probe.ts sign [--kind N --delay SEC --timeout SEC]',
  );
}

try {
  process.exitCode = await main();
} catch (error) {
  if (error instanceof UsageError) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = EXIT.usage;
  } else {
    // サーバの拒否（method_not_permitted など）も、時間切れも、ここに来る。
    const reason = describeFailure(error);
    out(`${stamp()} FAILED: ${reason}`);
    // 署名が不正な応答は、時間切れ・拒否とは別に exit 3（署名の検証失敗）。
    process.exitCode = reason === BAD_SIGNATURE ? EXIT.invalid : EXIT.failed;
  }
}
