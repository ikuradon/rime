// t550: a deployment never takes away a file that an older Rime on a phone still needs (docs/server-storage.md).
//
//   node scripts/release-files.mjs bundle [--first] <kept files> <address> <web build>
//   node scripts/release-files.mjs check <address> <web build>
//
// `bundle` adds the /_app/immutable/ files of the earlier releases to a new build and writes the list of all of them
// into the build. The files and their hashes come from a directory that the operator keeps, and `bundle` adds the new
// build to it. Nothing that the host serves enters a release: its list is only compared with the kept one. Neither the
// app nor its worker reads the list.
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

const LIST = "/_app/release-files.json";
const IMMUTABLE = "/_app/immutable";
const TIME_LIMIT_MS = 30_000;
// No name in a list may leave the directory.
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

/** @param {string} directory */
function filesIn(directory) {
  /** @type {Files} */
  const files = {};
  const top = join(directory, IMMUTABLE);
  if (!existsSync(top)) return files;
  for (const entry of readdirSync(top, { recursive: true, withFileTypes: true }))
    if (entry.isFile()) {
      const file = join(entry.parentPath, entry.name);
      files[file.slice(directory.length)] = sha256(readFileSync(file));
    }
  return files;
}

/**
 * The file appears whole or not at all.
 * @param {string} directory @param {string} path @param {string | Buffer} content
 */
function put(directory, path, content) {
  const unfinished = join(directory, `${LIST}.tmp`);
  mkdirSync(dirname(join(directory, path)), { recursive: true });
  writeFileSync(unfinished, content, { flush: true });
  renameSync(unfinished, join(directory, path));
}

/**
 * The first release of all: no list at the address, and nothing kept but what a first bundle of this same build left
 * when it broke off.
 * @param {string} kept @param {Files} files
 */
async function mustBeFirst(kept, files) {
  // Only a definite answer counts: a host in trouble may well have a release.
  const { status, headers } = await get(LIST);
  const html = headers.get("content-type")?.startsWith("text/html") === true;
  if (status !== 404 && !(status === 200 && html))
    throw new Error(`${LIST}: status ${status}, so there may be a release`);
  const names = existsSync(kept) ? readdirSync(kept) : [];
  const list = join(kept, LIST);
  const held = Object.entries(filesIn(kept));
  if (existsSync(list)) held.push(...Object.entries(parseList(readFileSync(list, "utf8"))));
  if (names.some((name) => name !== "_app") || held.some(([path, hash]) => files[path] !== hash))
    throw new Error(`${kept} is not empty`);
}

/** @param {string} kept */
async function earlierFiles(kept) {
  const earlier = parseList(readFileSync(join(kept, LIST), "utf8"));
  const published = await publishedList().catch((error) => {
    throw new Error(`published ${LIST}: ${reason(error)}`);
  });
  for (const [path, hash] of Object.entries(published))
    if (earlier[path] !== hash)
      throw new Error(`${path} is published but not kept: old kept files, or a changed host`);
  for (const [path, hash] of Object.entries(earlier)) {
    const file = join(kept, path);
    if (!existsSync(file) || sha256(readFileSync(file)) !== hash)
      throw new Error(`${path}: the kept file is missing or changed`);
  }
  return earlier;
}

/** @param {string} kept @param {boolean} first */
async function bundle(kept, first) {
  if (`${kept}/`.startsWith(`${build}/`)) throw new Error("the kept files are inside the build");
  const files = filesIn(build);
  parseList(JSON.stringify(files));
  if (first) await mustBeFirst(kept, files);
  const earlier = first ? {} : await earlierFiles(kept);
  for (const [path, hash] of Object.entries(earlier))
    if ((files[path] ?? hash) !== hash) throw new Error(`${path}: same name, other content`);

  // Files first, lists last: whatever breaks off can be repeated with the same build.
  const added = Object.keys(earlier).filter((path) => files[path] === undefined);
  for (const path of added) put(build, path, readFileSync(join(kept, path)));
  for (const path of Object.keys(files))
    if (earlier[path] === undefined) put(kept, path, readFileSync(join(build, path)));
  const all = { ...earlier, ...files };
  const text = `${JSON.stringify(all, null, 2)}\n`;
  put(kept, LIST, text);
  put(build, LIST, text);
  console.warn(`bundle: ${added.length} earlier files added, ${Object.keys(all).length} in all`);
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
  // The next bundle compares the published list with the kept one.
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
if (first) rest.shift();
const kept = command === "bundle" ? rest.shift() : undefined;
const [address = "", directory = "", ...extra] = rest;
const build = resolve(directory);
if ((command !== "bundle" && command !== "check") || directory === "" || extra.length > 0) {
  console.error(
    "Usage: release-files.mjs bundle [--first] <kept files> <address> <web build>\n" +
      "       release-files.mjs check <address> <web build>",
  );
  process.exit(2);
}
try {
  if (kept === undefined) await check();
  else await bundle(resolve(kept), first);
} catch (error) {
  console.error(`${command}: ${reason(error)}`);
  if (command === "bundle")
    console.error(
      "--first is for the first release of all. Never add it later: docs/server-storage.md",
    );
  process.exitCode = 1;
}
