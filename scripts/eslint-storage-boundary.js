// oxlint-disable eslint/max-lines -- Keep the storage boundary and its sync exceptions together.
import { checkComputed, checkReflect } from "./eslint-storage-globals.js";
import { readFileSync, statSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, relative, resolve, sep } from "node:path";
import ts from "typescript";

const root = resolve(import.meta.dirname, "..");
const appNames = ["web", "kit"];
export const sourceRoots = [...appNames.map((name) => `apps/${name}/src`), "packages/*/src"];
const scriptExtensions = ["js", "mjs", "cjs", "jsx", "ts", "mts", "cts", "tsx"];
const extensions = [...scriptExtensions, "svelte"];
const generatedDirs = new Set(["node_modules", "build", ".svelte-kit"]);

export const sourceFiles = sourceRoots.map((dir) => `${dir}/**/*.{${extensions.join(",")}}`);
export const scriptFiles = sourceRoots.map((dir) => `${dir}/**/*.{${scriptExtensions.join(",")}}`);
const helperNames = [
  "browser-abort-support",
  "clients-logout-test-support",
  "confirm-support",
  "flow-support",
  "handler-support",
  "handoff-e2e-locks",
  "handoff-e2e-server",
  "handoff-e2e-support",
  "integration-support",
  "recovery.integration-support",
  "repair.integration-support",
  "repair-reread.integration-support",
  "recovery-assertions",
  "session-support",
  "signed-record-support",
  "test-support",
  "test-job-support",
  "wasm-support",
];
export const testFiles = [
  "**/*.spec.*",
  ...helperNames.map((name) => `**/${name}.{${extensions.join(",")}}`),
];
const storagePath = "/apps/web/src/lib/storage/";
const publicStorage = new Set(["index.ts", "connection.ts", "bytes.ts"]);
const rawMembers = new Set([
  "indexedDB",
  "transaction",
  "objectStore",
  "openCursor",
  "openKeyCursor",
]);
const webLib = resolve(root, "apps/web/src/lib");
const storageDir = resolve(webLib, "storage");
const wasmEntry = resolve(root, "crates/rime-wasm/pkg/rime_wasm.js");

// The sync manifest walks the source imports of these files, including types.
// Keep their storage imports on the same public bindings without walking the barrel.
/** @type {Record<string, Record<string, readonly string[]>>} */
const syncStorageImports = {
  "account/devices.ts": {
    "current-device.ts": ["type CurrentDeviceRef"],
    "db.ts": ["type DbSource"],
    "known-shares.ts": ["recordKnownShares"],
    "persist.ts": ["requestPersistentStorage", "type PersistentStorage"],
  },
  "account/protocol.ts": { "share-store.ts": ["type JsShareStore"] },
  "account/wasm.ts": { "share-store.ts": ["type JsShareStore"] },
  "api/durable.ts": {
    "db.ts": ["type DbSource"],
    "ops.ts": ["completeOp", "listOps", "loadOp", "saveOp"],
  },
  "sync/log.ts": {
    "current-device.ts": ["type CurrentDeviceRef"],
    "db.ts": ["type DbSource"],
    "job-writer.ts": ["type JobWriter"],
  },
  "sync/store.ts": {
    "permission-store.ts": [
      "type VerifiedEntry",
      "type LocalLog",
      "type Candidate",
      "type CandidateLog",
      "type PermissionLogScope",
      "LogStore",
    ],
  },
};

/** @param {string} indexSource */
export function verifySyncStorageExports(indexSource) {
  const index = resolve(storageDir, "index.ts");
  const source = ts.createSourceFile(index, indexSource, ts.ScriptTarget.Latest);
  /** @type {Map<string, Set<string>>} */
  const exports = new Map();
  for (const statement of source.statements) {
    if (!ts.isExportDeclaration(statement) || statement.moduleSpecifier === undefined) continue;
    const { exportClause, moduleSpecifier } = statement;
    if (
      exportClause === undefined ||
      !ts.isNamedExports(exportClause) ||
      !ts.isStringLiteral(moduleSpecifier)
    )
      continue;
    const target = resolve(dirname(index), moduleSpecifier.text);
    const publicBindings = exports.get(target) ?? new Set();
    for (const binding of exportClause.elements) {
      if (binding.propertyName !== undefined) continue;
      const prefix = statement.isTypeOnly || binding.isTypeOnly ? "type " : "";
      publicBindings.add(prefix + binding.name.text);
    }
    exports.set(target, publicBindings);
  }
  for (const modules of Object.values(syncStorageImports)) {
    for (const [module, bindings] of Object.entries(modules)) {
      const publicBindings = exports.get(resolve(storageDir, module));
      for (const binding of bindings) {
        if (publicBindings?.has(binding) !== true) {
          throw new Error(`Expected storage/index.ts to re-export ${binding} from ./${module}`);
        }
      }
    }
  }
}

verifySyncStorageExports(readFileSync(resolve(storageDir, "index.ts"), "utf8"));

/** @param {string} name */
function rawIndexedDb(name) {
  return rawMembers.has(name) || /^IDB[A-Z]/u.test(name);
}

/** @param {string} filename */
function applicationRoot(filename) {
  const [area, app] = relative(root, filename).split(sep);
  return area === "apps" && app !== undefined && appNames.includes(app)
    ? resolve(root, "apps", app)
    : root;
}

/** @param {string} filename @param {string} path */
function localImport(filename, path) {
  const appRoot = applicationRoot(filename);
  if (path.startsWith("/")) return resolve(appRoot, `.${path}`);
  if (path.startsWith("#lib/")) return resolve(webLib, path.slice(5));
  if (path.startsWith("$lib/")) return resolve(appRoot, "src/lib", path.slice(5));
  if (path.startsWith(".")) return resolve(dirname(filename), path);
  return null;
}

/** @param {string} filename */
function inSourceTree(filename) {
  const path = relative(root, filename);
  const [area, name, directory, ...parts] = path.split(sep);
  const extension = extname(filename).slice(1);
  // SvelteKit provides the only extensionless local imports used by pages.
  return (
    !isAbsolute(path) &&
    directory === "src" &&
    name !== undefined &&
    (area === "packages" || (area === "apps" && appNames.includes(name))) &&
    !parts.some((part) => generatedDirs.has(part)) &&
    (extensions.includes(extension) ||
      extension === "css" ||
      (parts[0] === "routes" && parts.at(-1) === "$types"))
  );
}

/** @param {string} path */
function isTestImport(path) {
  const filename = basename(path);
  const ext = extname(filename);
  const stem = extensions.includes(ext.slice(1)) ? filename.slice(0, -ext.length) : filename;
  return helperNames.includes(stem) || /\.spec(?:\.|$)/u.test(filename);
}

/**
 * @param {string} filename
 * @param {string} specifier
 * @returns {"test" | "internal" | "outside" | null}
 */
function blockedImport(filename, specifier) {
  const importPath = specifier.replace(/\?.*$|(?<=.)#.*$/u, "");
  if (importPath.startsWith("fake-indexeddb") || isTestImport(importPath)) return "test";
  const resolved = localImport(filename, importPath);
  if (resolved === null || resolved === wasmEntry) return null;
  if (isTestImport(resolved)) return "test";
  if (
    !inSourceTree(resolved) ||
    statSync(resolved, { throwIfNoEntry: false })?.isDirectory() === true
  )
    return "outside";
  const marker = resolved.indexOf(storagePath);
  if (marker === -1 || filename.includes(storagePath)) return null;
  const target = resolved.slice(marker + storagePath.length);
  return publicStorage.has(target) ? null : "internal";
}

/**
 * @param {import("eslint").Rule.Node} node
 * @returns {node is Extract<import("eslint").Rule.Node, {type: "CallExpression"}>}
 */
function isViteGlob(node) {
  if (node.type !== "CallExpression") return false;
  const { callee } = node;
  return (
    callee.type === "MemberExpression" &&
    callee.object.type === "MetaProperty" &&
    callee.object.meta.name === "import" &&
    callee.object.property.name === "meta" &&
    (callee.computed
      ? callee.property.type === "Literal" && callee.property.value === "glob"
      : callee.property.type === "Identifier" && callee.property.name === "glob")
  );
}

/**
 * @param {import("eslint").Rule.RuleContext} context
 * @param {import("eslint").Rule.Node} node
 */
function checkGlob(context, node) {
  if (!isViteGlob(node)) return;
  const first = node.arguments[0];
  const patterns = first?.type === "ArrayExpression" ? first.elements : [first];
  for (const pattern of patterns) {
    if (pattern?.type !== "Literal" || typeof pattern.value !== "string") {
      context.report({ node, messageId: "dynamic" });
      continue;
    }
    if (resolve(dirname(context.filename), pattern.value) === wasmEntry) continue;
    context.report({
      node: pattern,
      messageId: blockedImport(context.filename, pattern.value) ?? "dynamic",
    });
  }
}

/**
 * @param {import("eslint").Rule.RuleContext} context
 * @param {(import("eslint").JSSyntaxElement & { value?: unknown }) | null | undefined} source
 * @param {NamedDeclaration} [declaration]
 */
function checkImport(context, source, declaration) {
  if (source === null || source === undefined) return;
  if (source.type !== "Literal" || typeof source.value !== "string") {
    context.report({ node: source, messageId: "dynamic" });
    return;
  }
  const messageId = blockedImport(context.filename, source.value);
  if (
    messageId === "internal" &&
    declaration &&
    allowedSyncImport(context.filename, source.value, declaration)
  )
    return;
  if (messageId !== null) context.report({ node: source, messageId });
}

/**
 * @typedef {Extract<import("eslint").Rule.Node, {type: "ImportDeclaration" | "ExportNamedDeclaration"}>} NamedDeclaration
 */

/**
 * @param {string} filename
 * @param {string} source
 * @param {NamedDeclaration} node
 */
function allowedSyncImport(filename, source, node) {
  // The sync manifest checker follows relative paths for these storage dependencies.
  if ((!source.startsWith("./") && !source.startsWith("../")) || node.specifiers.length === 0)
    return false;
  const target = resolve(dirname(filename), source);
  const importer = relative(webLib, filename).split(sep).join("/");
  const bindings = syncStorageImports[importer]?.[relative(storageDir, target)];
  if (bindings === undefined) return false;
  const typeOnly =
    ("importKind" in node && node.importKind === "type") ||
    ("exportKind" in node && node.exportKind === "type");
  return node.specifiers.every((specifier) => bindings.includes(bindingName(specifier, typeOnly)));
}

/**
 * @param {NamedDeclaration["specifiers"][number]} specifier
 * @param {boolean} typeOnly
 */
function bindingName(specifier, typeOnly) {
  if (specifier.type === "ImportSpecifier" && specifier.imported.type === "Identifier") {
    const prefix =
      typeOnly || ("importKind" in specifier && specifier.importKind === "type") ? "type " : "";
    return prefix + specifier.imported.name;
  }
  if (specifier.type === "ExportSpecifier" && specifier.local.type === "Identifier") {
    const prefix =
      typeOnly || ("exportKind" in specifier && specifier.exportKind === "type") ? "type " : "";
    return prefix + specifier.local.name;
  }
  return "";
}

/** @type {import("eslint").Rule.RuleModule} */
export const storageBoundary = {
  meta: {
    messages: {
      internal: "Import the public storage API.",
      test: "Test helpers cannot be imported by product code.",
      raw: "Use a typed storage operation for IndexedDB access.",
      dynamic: "Use a static import so the storage boundary can be checked.",
      outside: "Local imports must stay within a storage-boundary source tree.",
    },
    schema: [],
  },
  // oxlint-disable-next-line eslint/max-lines-per-function -- Keep the syntax visitors together.
  create(context) {
    const insideStorage = context.filename.includes(storagePath);

    /**
     * @param {import("eslint").Rule.Node} node
     * @param {unknown} name
     */
    function checkRaw(node, name) {
      if (insideStorage || typeof name !== "string" || !rawIndexedDb(name)) return;
      context.report({ node, messageId: "raw" });
    }

    return {
      CallExpression: (node) => {
        if (node.callee.type === "Identifier" && node.callee.name === "require") {
          checkImport(context, node.arguments[0]);
        } else {
          checkGlob(context, node);
          if (!insideStorage) checkReflect(context, node);
        }
      },
      MemberExpression: (node) => {
        if (!insideStorage) checkComputed(context, node, rawIndexedDb);
      },
      ImportDeclaration: (node) => {
        checkImport(context, node.source, node);
      },
      ExportNamedDeclaration: (node) => {
        checkImport(context, node.source, node);
      },
      ExportAllDeclaration: (node) => {
        checkImport(context, node.source);
      },
      ImportExpression: (node) => {
        checkImport(context, node.source);
      },
      /** @param {import("eslint").Rule.Node} node */
      "TSExternalModuleReference > Literal": (node) => {
        checkImport(context, node);
      },
      Identifier: (node) => {
        checkRaw(node, node.name);
      },
      Literal: (node) => {
        checkRaw(node, node.value);
      },
      TemplateElement: (node) => {
        checkRaw(node, node.value.cooked);
      },
    };
  },
};
