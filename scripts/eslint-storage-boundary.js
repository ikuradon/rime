import { getStaticValue } from "@eslint-community/eslint-utils";
import { statSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, relative, resolve, sep } from "node:path";

const root = resolve(import.meta.dirname, "..");
const appNames = ["web", "kit"];
const sourceRoots = [...appNames.map((name) => `apps/${name}/src`), "packages/*/src"];
const scriptExtensions = ["js", "mjs", "cjs", "jsx", "ts", "mts", "cts", "tsx"];
const extensions = [...scriptExtensions, "svelte"];
const generatedDirs = new Set(["node_modules", "build", ".svelte-kit"]);

export const sourceFiles = sourceRoots.map((dir) => `${dir}/**/*.{${extensions.join(",")}}`);
export const scriptFiles = sourceRoots.map((dir) => `${dir}/**/*.{${scriptExtensions.join(",")}}`);
const helperNames = [
  "clients-logout-test-support",
  "confirm-support",
  "flow-support",
  "handler-support",
  "handoff-e2e-locks",
  "handoff-e2e-server",
  "handoff-e2e-support",
  "integration-support",
  "recovery.integration-support",
  "recovery-assertions",
  "session-support",
  "signed-record-support",
  "test-support",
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
const wasmEntry = resolve(root, "crates/rime-wasm/pkg/rime_wasm.js");
const globalNames = new Set(["globalThis", "window", "self"]);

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
 * @param {import("eslint").Rule.Node} node
 */
function checkComputed(context, node) {
  if (node.type !== "MemberExpression" || !node.computed || context.filename.includes(storagePath))
    return;
  const { object, property } = node;
  if (property.type !== "Literal" && object.type === "Identifier" && globalNames.has(object.name)) {
    context.report({ node, messageId: "raw" });
    return;
  }
  // The Literal visitor checks this case.
  if (property.type === "Literal") return;
  const result = getStaticValue(property, context.sourceCode.getScope(node));
  if (typeof result?.value === "string" && rawIndexedDb(result.value)) {
    context.report({ node, messageId: "raw" });
  }
}

/**
 * @param {import("eslint").Rule.RuleContext} context
 * @param {(import("eslint").JSSyntaxElement & { value?: unknown }) | null | undefined} source
 */
function checkImport(context, source) {
  if (source === null || source === undefined) return;
  if (source.type !== "Literal" || typeof source.value !== "string") {
    context.report({ node: source, messageId: "dynamic" });
    return;
  }
  const messageId = blockedImport(context.filename, source.value);
  if (messageId !== null) context.report({ node: source, messageId });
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
  create(context) {
    const file = context.filename;

    /**
     * @param {import("eslint").Rule.Node} node
     * @param {unknown} name
     */
    function checkRaw(node, name) {
      if (file.includes(storagePath) || typeof name !== "string" || !rawIndexedDb(name)) return;
      context.report({ node, messageId: "raw" });
    }

    return {
      CallExpression: (node) => {
        if (node.callee.type === "Identifier" && node.callee.name === "require") {
          checkImport(context, node.arguments[0]);
        } else {
          checkGlob(context, node);
        }
      },
      MemberExpression: (node) => {
        checkComputed(context, node);
      },
      ImportDeclaration: (node) => {
        checkImport(context, node.source);
      },
      ExportNamedDeclaration: (node) => {
        checkImport(context, node.source);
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
