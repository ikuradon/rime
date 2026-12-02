import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path/posix";
import { pathToFileURL } from "node:url";
import ts from "typescript";

const manifestPath = "packages/api-types/src/sync-rules-manifest.ts";
const roots = [
  "apps/web/src/lib/sync/append-record.ts",
  "apps/web/src/lib/sync/checkpoint.ts",
  "apps/web/src/lib/sync/log.ts",
  "apps/web/src/lib/sync/read.ts",
];
const rustPath = /^crates\/rime-(api|core|wasm)\/(src\/|Cargo\.toml$|build\.rs$)/u;
const rustTest = /\/tests(?:\/|\.rs$)|_test\.rs$/u;

interface Snapshot {
  has(file: string): boolean;
  read(file: string): string | undefined;
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function repairReread(tree: Snapshot, value: unknown) {
  if (
    !object(value) ||
    Object.keys(value).length !== 2 ||
    value["decision"] !== "unchanged" ||
    typeof value["test"] !== "string" ||
    !tree.has(value["test"])
  )
    throw new Error("Invalid repair_reread decision or test");
  return { decision: value["decision"], test: value["test"] };
}

function manifestEntry(tree: Snapshot, entry: unknown) {
  if (!object(entry)) throw new Error("Invalid sync rule");
  const { api_protocol, rules_id, series, decision, basis, repair_reread, repair_reread_start } =
    entry;
  if (
    typeof api_protocol !== "number" ||
    !Number.isSafeInteger(api_protocol) ||
    api_protocol <= 0 ||
    api_protocol > 0xffffffff ||
    typeof rules_id !== "string" ||
    !/^[0-9a-f]{64}$/u.test(rules_id) ||
    typeof series !== "number" ||
    !Number.isSafeInteger(series) ||
    series <= 0 ||
    series > 0xffffffff ||
    (decision !== "initial" && decision !== "compatible" && decision !== "incompatible") ||
    typeof basis !== "string" ||
    basis.trim().length === 0
  )
    throw new Error("Invalid or repeated sync rule");
  if (repair_reread_start !== undefined && repair_reread_start !== true)
    throw new Error("Invalid repair_reread_start");
  return {
    api_protocol,
    rules_id,
    series,
    decision,
    basis,
    repair_reread: repair_reread === undefined ? undefined : repairReread(tree, repair_reread),
    repair_reread_start,
  };
}

function checkHistory(entries: ReturnType<typeof manifestEntry>[]) {
  let rereadTest: string | undefined;
  for (const [index, entry] of entries.entries()) {
    const { api_protocol, series, decision, repair_reread, repair_reread_start } = entry;
    const prior = entries[index - 1];
    const valid =
      prior === undefined
        ? series === 1 && decision === "initial"
        : series === prior.series
          ? api_protocol === prior.api_protocol && decision === "compatible"
          : series === prior.series + 1 &&
            api_protocol >= prior.api_protocol &&
            decision === "incompatible";
    if (!valid) throw new Error("Invalid sync rules compatibility decision");
    // PR 4 marks the first release able to publish a repair in production.
    if (repair_reread_start === true) {
      if (
        rereadTest !== undefined ||
        decision !== "compatible" ||
        repair_reread === undefined ||
        !/^apps\/web\/.+\.spec\.ts$/u.test(repair_reread.test)
      )
        throw new Error("Invalid repair_reread_start or Web reread test");
      rereadTest = repair_reread.test;
    }
    if (rereadTest !== undefined && decision === "compatible" && repair_reread?.test !== rereadTest)
      throw new Error("Compatible sync rules require the release repair_reread test");
  }
}

function manifest(tree: Snapshot) {
  const text = tree.read(manifestPath);
  if (text === undefined) throw new Error("Missing sync rules manifest");
  const envelope = /^export const syncRulesManifest = String\.raw`([^$`]*)`;$/u.exec(text.trim());
  const json = envelope?.[1];
  if (json === undefined) throw new Error("Invalid sync rules manifest envelope");
  const parsed: unknown = JSON.parse(json);
  const raw: unknown = object(parsed) ? parsed["rules"] : null;
  if (!Array.isArray(raw) || raw.length === 0) throw new Error("Missing sync rules history");
  const entries = (raw as unknown[]).map((entry) => manifestEntry(tree, entry));
  if (new Set(entries.map((entry) => entry.rules_id)).size !== entries.length)
    throw new Error("Invalid or repeated sync rule");
  checkHistory(entries);
  return entries;
}

function validationFiles(tree: Snapshot) {
  const seen = new Set<string>();
  const pending = [...roots];
  while (pending.length > 0) {
    const file = pending.pop();
    if (file === undefined || seen.has(file)) continue;
    seen.add(file);
    if (!/\.[cm]?[jt]s$/u.test(file)) continue;
    const source = tree.read(file);
    if (source === undefined) continue;
    for (const { fileName } of ts.preProcessFile(source, true, true).importedFiles) {
      // Reject local aliases before they can hide a dependency from the closure.
      if (/^(?:#|\$lib(?:\/|$)|\/)/u.test(fileName))
        throw new Error(`Sync validation requires a relative import in ${file}: ${fileName}`);
      let path;
      if (fileName.startsWith(".")) path = join(dirname(file), fileName);
      else if (fileName.startsWith("@rime/")) {
        const [name, ...rest] = fileName.slice("@rime/".length).split("/");
        if (name === undefined) continue;
        path = join("packages", name, "src", rest.join("/") || "index.ts");
      } else continue;
      const resolved = [path, path.replace(/\.js$/u, ".ts"), `${path}.ts`, `${path}/index.ts`].find(
        (candidate) => tree.has(candidate),
      );
      if (resolved !== undefined && resolved !== manifestPath) pending.push(resolved);
    }
  }
  return seen;
}

export function checkRulesChange(before: Snapshot, after: Snapshot, changed: string[]) {
  const previous = before.has(manifestPath) ? manifest(before) : [];
  const latest = manifest(after);
  if (JSON.stringify(previous) !== JSON.stringify(latest.slice(0, previous.length)))
    throw new Error("Sync rules history is append-only");
  const paths = new Set([...validationFiles(before), ...validationFiles(after)]);
  const validationChanged = changed.filter(
    (path) =>
      paths.has(path) ||
      (rustPath.test(path) && !rustTest.test(path)) ||
      ["Cargo.lock", "Cargo.toml", "pnpm-lock.yaml"].includes(path),
  );
  if (validationChanged.length > 0 && latest.length <= previous.length)
    throw new Error(
      `Sync validation changed without a new rules_id and compatibility decision:\n${validationChanged.join("\n")}`,
    );
}

function git(...args: string[]) {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
}

function snapshot(revision?: string): Snapshot {
  const files = new Set(
    (revision === undefined
      ? git("ls-files", "-z", "--cached", "--others", "--exclude-standard")
      : git("ls-tree", "-rz", "--name-only", revision)
    ).split("\0"),
  );
  const has = (file: string) => files.has(file) && (revision !== undefined || existsSync(file));
  return {
    has,
    read(file) {
      return has(file)
        ? revision === undefined
          ? readFileSync(file, "utf8")
          : git("show", `${revision}:${file}`)
        : undefined;
    },
  };
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const base = process.argv[2];
    if (base === undefined || base === "")
      throw new Error("Usage: node packages/api-types/test/check-sync-rules.mts <base> [head]");
    const head = process.argv[3];
    const changed = git(
      "diff",
      "--name-only",
      "--no-renames",
      "-z",
      base,
      ...(head === undefined ? [] : [head]),
    ).split("\0");
    if (head === undefined)
      changed.push(...git("ls-files", "-z", "--others", "--exclude-standard").split("\0"));
    checkRulesChange(snapshot(base), snapshot(head), changed);
    process.stdout.write("Sync rules manifest and validation diff agree\n");
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
