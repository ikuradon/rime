// t550: a deployment never takes away a file that an older Rime on a phone still needs (docs/server-storage.md).
//
//   node scripts/release-files.mjs bundle [--first] <address> <web build>
//   node scripts/release-files.mjs check <address> <web build>
//
// `bundle` adds the /_app/immutable/ files of the earlier releases to a new build and writes the list of all of them
// into the build. The files and the list come from the app's own address: every published build holds both, so there
// is nothing to keep, or to forget, between two releases. Neither the app nor its worker reads the list.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const LIST = "/_app/release-files.json";
const IMMUTABLE = "/_app/immutable";
const TIME_LIMIT_MS = 30_000;
// The list comes over the network: no name in it may leave the directory.
const NAME = /^\/_app\/immutable(?:\/[\w-][\w.~-]*)+$/u;

/** @typedef {Record<string, string>} Files Path to SHA-256. */

/** @param {string} path */
async function get(path) {
  const response = await fetch(new URL(path, address), {
    headers: { "cache-control": "no-cache" },
    redirect: "manual",
    signal: AbortSignal.timeout(TIME_LIMIT_MS),
  });
  const { status, headers } = response;
  return { status, headers, content: Buffer.from(await response.arrayBuffer()) };
}

/** @param {Buffer} content */
function sha256(content) {
  return createHash("sha256").update(content).digest("hex");
}

/** @param {unknown} error */
function reason(error) {
  if (!(error instanceof Error)) return String(error);
  return error.cause instanceof Error ? `${error.message}: ${error.cause.message}` : error.message;
}

/** @param {string} text @returns {Files} */
function parseList(text) {
  /** @type {unknown} */
  const list = JSON.parse(text);
  if (typeof list !== "object" || list === null) throw new Error("not a list of files");
  /** @type {Files} */
  const files = {};
  for (const [path, hash] of Object.entries(list)) {
    if (!NAME.test(path) || typeof hash !== "string" || !/^[\da-f]{64}$/u.test(hash))
      throw new Error(`unexpected entry ${path}`);
    files[path] = hash;
  }
  if (!Object.keys(files).some((path) => path.endsWith(".wasm"))) throw new Error("no WASM file");
  return files;
}

/** @returns {Promise<Files>} */
async function publishedList() {
  const { status, content } = await get(LIST);
  if (status !== 200) throw new Error(`status ${status}`);
  return parseList(content.toString());
}

/** @param {boolean} first */
async function bundle(first) {
  /** @type {Files} */
  const files = {};
  for (const entry of readdirSync(join(build, IMMUTABLE), { recursive: true, withFileTypes: true }))
    if (entry.isFile()) {
      const file = join(entry.parentPath, entry.name);
      files[file.slice(build.length)] = sha256(readFileSync(file));
    }

  /** @type {Files} */
  let earlier = {};
  try {
    earlier = await publishedList();
  } catch (error) {
    if (!first) throw new Error(`${LIST} of the last release: ${reason(error)}`, { cause: error });
  }
  if (first && Object.keys(earlier).length > 0)
    throw new Error("--first: this address already has a release");

  let added = 0;
  for (const [path, hash] of Object.entries(earlier)) {
    if (files[path] === hash) continue;
    if (files[path] !== undefined) throw new Error(`${path}: same name, other content`);
    // oxlint-disable-next-line eslint/no-await-in-loop -- One request at a time is kind to the host.
    const { status, content } = await get(path);
    if (status !== 200) throw new Error(`${path}: status ${status}`);
    if (sha256(content) !== hash) throw new Error(`${path}: other content than in the list`);
    mkdirSync(dirname(join(build, path)), { recursive: true });
    writeFileSync(join(build, path), content, { flag: "wx" });
    files[path] = hash;
    added += 1;
  }
  const text = `${JSON.stringify(files, null, 2)}\n`;
  parseList(text);
  writeFileSync(join(build, LIST), text);
  console.warn(`bundle: ${added} earlier files added, ${Object.keys(files).length} in all`);
}

/** @param {string} path @param {string} hash */
async function wrongWasm(path, hash) {
  const { status, headers, content } = await get(path);
  if (status !== 200) return `status ${status}`;
  const type = headers.get("content-type");
  if (type !== "application/wasm") return `content-type ${type}`;
  const cache = headers.get("cache-control");
  if (cache !== "public, max-age=31536000, immutable") return `cache-control ${cache}`;
  return sha256(content) === hash ? undefined : "other content";
}

/** @param {string} path */
async function wrongMissing(path) {
  const { status } = await get(path);
  return status === 404 ? undefined : `a file that does not exist answers ${status}, not 404`;
}

/** @param {string} list */
async function wrongList(list) {
  // The next release starts from the published list.
  return JSON.stringify(await publishedList()) === JSON.stringify(parseList(list))
    ? undefined
    : "not the list of this build";
}

async function check() {
  if (!existsSync(join(build, LIST)))
    throw new Error(`${LIST}: not in the build; run bundle first`);
  const list = readFileSync(join(build, LIST), "utf8");
  const wasm = Object.entries(parseList(list)).filter(([path]) => path.endsWith(".wasm"));
  const missing = `${IMMUTABLE}/assets/missing-${Date.now()}.wasm`;
  let failed = false;
  /** @param {string} path @param {Promise<string | undefined>} answer */
  const report = async (path, answer) => {
    const wrong = await answer.catch(reason);
    if (wrong === undefined) return;
    console.error(`${path}: ${wrong}`);
    failed = true;
  };
  for (const [path, hash] of wasm)
    // oxlint-disable-next-line eslint/no-await-in-loop -- One request at a time is kind to the host.
    await report(path, wrongWasm(path, hash));
  await report(missing, wrongMissing(missing));
  await report(LIST, wrongList(list));
  if (failed) throw new Error("the release is not finished");
  console.warn(`check: ${wasm.length} WASM files answer as they should`);
}

const [command, ...rest] = process.argv.slice(2);
const first = command === "bundle" && rest[0] === "--first";
const [address = "", directory = "", ...extra] = first ? rest.slice(1) : rest;
const build = resolve(directory);
if ((command !== "bundle" && command !== "check") || directory === "" || extra.length > 0) {
  console.error("Usage: release-files.mjs bundle [--first] | check <address> <web build>");
  process.exit(2);
}
try {
  if (command === "bundle") await bundle(first);
  else await check();
} catch (error) {
  console.error(`${command}: ${reason(error)}`);
  process.exitCode = 1;
}
