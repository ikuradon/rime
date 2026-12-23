/* oxlint-disable typescript/no-unsafe-assignment -- The manifest, which CI checks, is read as JSON. */
// t533: makes the release before the current sync rules out of the C3 products, for the test of a deployment that
// changes `rules_id`. The newest entry of the manifest is blanked with spaces of the same length in rime-server, the
// WASM package and the scripts, so that no second Rust build is needed. The page files also get a version name of their
// own, as every build has one.
//
//   node scripts/c3-previous-rules.mjs <web build> <new web build> <rime-server> <new rime-server>
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { extname, join } from "node:path";

const [web, previousWeb, server, previousServer] = process.argv.slice(2);
if (previousServer === undefined)
  throw new Error("Usage: c3-previous-rules.mjs <web> <new web> <server> <new server>");

const source = readFileSync("packages/api-types/src/sync-rules-manifest.ts", "utf8");
/** @type {{ rules: { rules_id: string }[] }} */
const { rules } = JSON.parse(source.slice(source.indexOf("`") + 1, source.lastIndexOf("`")));
const newest = String(rules.at(-1)?.rules_id);

/**
 * Blanks from the comma before the newest entry to the end of its object. `text` holds one byte per character.
 * @param {string} text
 * @param {string} name
 */
function blank(text, name) {
  // Only the manifest: other code names the same id to read a record.
  const id = new RegExp(`"rules_id":\\s*"${newest}"`, "u").exec(text)?.index;
  if (id === undefined) return text;
  const start = text.lastIndexOf("},", id) + 1;
  // The newest entry is the last of the list. Its `basis` may hold braces of its own.
  const length = /\}\s*\]\s*\}/u.exec(text.slice(start))?.index ?? 0;
  const entry = text.slice(start, start + length + 1);
  if (start === 0 || entry.split('"api_protocol"').length !== 2)
    throw new Error(`Unexpected manifest in ${name}`);
  return text.slice(0, start) + entry.replaceAll(/[^\n]/gu, " ") + text.slice(start + entry.length);
}

/** @type {{ version: string }} */
const { version } = JSON.parse(readFileSync(join(web, "_app", "version.json"), "utf8"));
const previousVersion = `0${version.slice(1)}`;

/** @param {string} html */
function inlineHashes(html) {
  return [...html.matchAll(/<script[^>]*>([^]*?)<\/script>/gu)].map(([, script]) =>
    createHash("sha256").update(Buffer.from(script, "latin1")).digest("base64"),
  );
}

/**
 * The page's policy names its inline scripts by their hash.
 * @param {string} before
 * @param {string} after
 */
function renewPolicy(before, after) {
  const next = inlineHashes(after);
  let html = after;
  for (const [i, hash] of inlineHashes(before).entries()) html = html.replaceAll(hash, next[i]);
  return html;
}

rmSync(previousWeb, { recursive: true, force: true });
cpSync(web, previousWeb, { recursive: true });
// The files keep their names, so the older release gets another path: a browser may cache both.
renameSync(join(previousWeb, "_app", "immutable"), join(previousWeb, "_app", "immutabl0"));
const patched = new Set();
for (const file of readdirSync(previousWeb, { recursive: true, encoding: "utf8" })) {
  const kind = extname(file);
  if (![".js", ".wasm", ".html", ".css", ".json"].includes(kind)) continue;
  const path = join(previousWeb, file);
  const before = readFileSync(path, "latin1");
  let text = blank(before, file);
  if (text !== before) patched.add(file === "service-worker.js" ? file : kind);
  if (kind !== ".wasm")
    text = text.replaceAll("/immutable/", "/immutabl0/").replaceAll(version, previousVersion);
  if (kind === ".html") text = renewPolicy(before, text);
  if (text !== before) writeFileSync(path, text, "latin1");
}

const binary = readFileSync(server, "latin1");
const previousBinary = blank(binary, "rime-server");
if (previousBinary !== binary) patched.add("rime-server");
writeFileSync(previousServer, previousBinary, "latin1");
chmodSync(previousServer, 0o755);
for (const part of ["rime-server", "service-worker.js", ".js", ".wasm"])
  if (!patched.has(part)) throw new Error(`The sync rules manifest was not found: ${part}`);
