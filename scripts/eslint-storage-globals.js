import { findVariable, getStaticValue } from "@eslint-community/eslint-utils";

const globalNames = new Set(["globalThis", "window", "self"]);
const reflectors = new Set(["Reflect.get", "Object.getOwnPropertyDescriptor"]);
const expressionWrappers = new Set([
  "ChainExpression",
  "TSAsExpression",
  "TSInstantiationExpression",
  "TSNonNullExpression",
  "TSSatisfiesExpression",
  "TSTypeAssertion",
]);

/** @param {unknown} node @returns {node is Record<string, unknown> & {type: string}} */
function expression(node) {
  return (
    typeof node === "object" && node !== null && "type" in node && typeof node.type === "string"
  );
}

/** @param {unknown} node @returns {node is Extract<import("eslint").Rule.Node, {type: "MemberExpression"}>} */
function memberExpression(node) {
  return (
    expression(node) &&
    node.type === "MemberExpression" &&
    expression(node["object"]) &&
    expression(node["property"])
  );
}

/** @param {Extract<import("eslint").Rule.Node, {type: "MemberExpression"}>} member @param {import("eslint").Scope.Scope} scope */
function propertyName(member, scope) {
  const { property, computed } = member;
  if (!computed) return property.type === "Identifier" ? property.name : null;
  const result = getStaticValue(property, scope);
  return typeof result?.value === "string" ? result.value : null;
}

/** @param {string} base @param {string} field */
function memberNames(base, field) {
  if (
    globalNames.has(base) &&
    (globalNames.has(field) || field === "Reflect" || field === "Object")
  )
    return [field];
  const name = `${base}.${field}`;
  if (reflectors.has(name) || (reflectors.has(base) && (field === "call" || field === "apply")))
    return [name];
  return [];
}

/**
 * @param {string} name
 * @param {import("eslint").Scope.Scope} scope
 * @param {Set<import("eslint").Scope.Variable>} seen
 * @returns {string[]}
 */
function variableNames(name, scope, seen) {
  const variable = findVariable(scope, name);
  if (variable === null || variable.defs.length === 0) return [name];
  if (seen.has(variable)) return [];
  const visited = new Set(seen).add(variable);
  const [definition] = variable.defs;
  if (definition?.type !== "Variable" || definition.node.id.type !== "Identifier") return [];
  return [
    ...referencedNames(definition.node.init, variable.scope, visited),
    ...variable.references.flatMap((ref) => referencedNames(ref.writeExpr, ref.from, visited)),
  ];
}

/**
 * @param {unknown} node
 * @param {import("eslint").Scope.Scope} scope
 * @param {Set<import("eslint").Scope.Variable>} seen
 * @returns {string[]}
 */
function referencedNames(node, scope, seen = new Set()) {
  if (!expression(node)) return [];
  if (expressionWrappers.has(node.type)) return referencedNames(node["expression"], scope, seen);
  if (node.type === "Identifier" && typeof node["name"] === "string")
    return variableNames(node["name"], scope, seen);
  if (node.type === "SequenceExpression" && Array.isArray(node["expressions"]))
    return referencedNames(node["expressions"].at(-1), scope, seen);
  if (node.type === "ConditionalExpression")
    return [
      ...referencedNames(node["consequent"], scope, seen),
      ...referencedNames(node["alternate"], scope, seen),
    ];
  if (memberExpression(node)) {
    const field = propertyName(node, scope);
    if (field !== null)
      return referencedNames(node.object, scope, seen).flatMap((base) => memberNames(base, field));
  }
  return [];
}

/** @param {unknown} node @param {import("eslint").Scope.Scope} scope */
function refersToGlobal(node, scope) {
  return referencedNames(node, scope).some((name) => globalNames.has(name));
}

/**
 * @param {import("eslint").Rule.RuleContext} context
 * @param {import("eslint").Rule.Node} node
 * @param {(name: string) => boolean} rawIndexedDb
 */
export function checkComputed(context, node, rawIndexedDb) {
  if (node.type !== "MemberExpression" || !node.computed) return;
  const { object, property } = node;
  const scope = context.sourceCode.getScope(node);
  if (property.type !== "Literal" && refersToGlobal(object, scope)) {
    context.report({ node, messageId: "raw" });
    return;
  }
  // The Literal visitor checks this case.
  if (property.type === "Literal") return;
  const result = getStaticValue(property, scope);
  if (typeof result?.value === "string" && rawIndexedDb(result.value)) {
    context.report({ node, messageId: "raw" });
  }
}

/**
 * @param {string} name
 * @param {Extract<import("eslint").Rule.Node, {type: "CallExpression"}>["arguments"]} args
 * @param {import("eslint").Scope.Scope} scope
 */
function reflectsGlobal(name, args, scope) {
  const [first, second, third] = args;
  if (reflectors.has(name)) return second?.type !== "Literal" && refersToGlobal(first, scope);
  if (name.endsWith(".call")) return third?.type !== "Literal" && refersToGlobal(second, scope);
  if (name.endsWith(".apply")) {
    if (second?.type !== "ArrayExpression") return second !== undefined;
    const [target, key] = second.elements;
    return key?.type !== "Literal" && refersToGlobal(target, scope);
  }
  return false;
}

/**
 * @param {import("eslint").Rule.RuleContext} context
 * @param {Extract<import("eslint").Rule.Node, {type: "CallExpression"}>} node
 */
export function checkReflect(context, node) {
  const scope = context.sourceCode.getScope(node);
  if (
    referencedNames(node.callee, scope).some((name) => reflectsGlobal(name, node.arguments, scope))
  )
    context.report({ node, messageId: "raw" });
}
