import { findVariable, getStaticValue } from "@eslint-community/eslint-utils";

const globalNames = new Set(["globalThis", "window", "self"]);
const expressionWrappers = new Set([
  "ChainExpression",
  "TSAsExpression",
  "TSInstantiationExpression",
  "TSNonNullExpression",
  "TSSatisfiesExpression",
  "TSTypeAssertion",
]);

/**
 * @param {unknown} node
 * @param {import("eslint").Scope.Scope} scope
 * @param {Set<import("eslint").Scope.Variable>} seen
 * @returns {string | null}
 */
function referencedName(node, scope, seen = new Set()) {
  if (typeof node !== "object" || node === null || !("type" in node)) return null;
  if (typeof node.type === "string" && expressionWrappers.has(node.type) && "expression" in node) {
    return referencedName(node.expression, scope, seen);
  }
  if (node.type !== "Identifier" || !("name" in node) || typeof node.name !== "string") return null;
  const variable = findVariable(scope, node.name);
  if (variable === null || variable.defs.length === 0) return node.name;
  if (seen.has(variable)) return null;
  seen.add(variable);
  const [definition] = variable.defs;
  if (
    definition?.type === "Variable" &&
    definition.node.id.type === "Identifier" &&
    definition.node.init !== null
  )
    return referencedName(definition.node.init, variable.scope, seen);
  return null;
}

/**
 * @param {import("eslint").JSSyntaxElement} node
 * @param {import("eslint").Scope.Scope} scope
 */
function refersToGlobal(node, scope) {
  const name = referencedName(node, scope);
  return name !== null && globalNames.has(name);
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
 * @param {import("eslint").Rule.RuleContext} context
 * @param {Extract<import("eslint").Rule.Node, {type: "CallExpression"}>} node
 */
export function checkReflect(context, node) {
  const [target, key] = node.arguments;
  const { callee } = node;
  if (target === undefined || key === undefined || callee.type !== "MemberExpression") return;
  const scope = context.sourceCode.getScope(node);
  if (referencedName(callee.object, scope) !== "Reflect" || !refersToGlobal(target, scope)) return;
  const method = callee.computed
    ? getStaticValue(callee.property, scope)?.value
    : callee.property.type === "Identifier"
      ? callee.property.name
      : undefined;
  if (method === "get" && key.type !== "Literal") context.report({ node, messageId: "raw" });
}
