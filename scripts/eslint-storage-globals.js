import { findVariable, getStaticValue } from "@eslint-community/eslint-utils";

const globalNames = new Set(["globalThis", "window", "self"]);
const reflectors = new Set([
  "Reflect.get",
  "Reflect.getOwnPropertyDescriptor",
  "Object.getOwnPropertyDescriptor",
]);
const enumerators = new Set(["Object.entries", "Object.getOwnPropertyDescriptors"]);
const callThrough = "Function.prototype.call.call";
const functionMembers = new Set(["Function.prototype", "Function.prototype.call", callThrough]);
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

/** @param {unknown} node @returns {node is Extract<import("eslint").Rule.Node, {type: "Property"}>} */
function propertyNode(node) {
  return expression(node) && node.type === "Property";
}

/**
 * @param {Extract<import("eslint").Rule.Node, {type: "MemberExpression"}>["property"] | Extract<import("eslint").Rule.Node, {type: "Property"}>["key"]} key
 * @param {boolean} computed
 * @param {import("eslint").Scope.Scope} scope
 */
function propertyName(key, computed, scope) {
  if (!computed && key.type === "Identifier") return key.name;
  const value = getStaticValue(key, scope)?.value;
  return typeof value === "string" || typeof value === "number" ? String(value) : null;
}

/** @param {string} base @param {string} field */
function memberNames(base, field) {
  if (
    globalNames.has(base) &&
    (globalNames.has(field) || field === "Reflect" || field === "Object" || field === "Function")
  )
    return [field];
  const name = `${base}.${field}`;
  if (
    reflectors.has(name) ||
    enumerators.has(name) ||
    functionMembers.has(name) ||
    ((reflectors.has(base) || enumerators.has(base)) && (field === "call" || field === "apply"))
  )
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
  if (definition?.type !== "Variable") return [];
  const { id, init } = definition.node;
  if (id.type === "ObjectPattern") {
    const property = id.properties.find(
      (entry) => entry.type === "Property" && entry.value === definition.name,
    );
    const field =
      property?.type === "Property"
        ? propertyName(property.key, property.computed, variable.scope)
        : null;
    if (field === null) return [];
    return referencedMemberNames(init, field, variable.scope, visited);
  }
  if (id.type !== "Identifier") return [];
  return [
    ...referencedNames(init, variable.scope, visited),
    ...variable.references.flatMap((ref) => referencedNames(ref.writeExpr, ref.from, visited)),
  ];
}

/**
 * @param {unknown} object
 * @param {string} field
 * @param {import("eslint").Scope.Scope} scope
 * @param {Set<import("eslint").Scope.Variable>} seen
 */
function referencedMemberNames(object, field, scope, seen) {
  if (expression(object)) {
    if (
      object.type === "ArrayExpression" &&
      Array.isArray(object["elements"]) &&
      /^(?:0|[1-9]\d*)$/u.test(field)
    ) {
      /** @type {unknown[]} */
      const elements = object["elements"];
      const index = Number(field);
      const spread = elements.findIndex(
        (element) => expression(element) && element.type === "SpreadElement",
      );
      if (spread !== -1 && index >= spread) return [];
      return referencedNames(elements[index], scope, seen);
    }
    if (object.type === "ObjectExpression" && Array.isArray(object["properties"])) {
      /** @type {unknown[]} */
      const properties = object["properties"];
      for (let index = properties.length - 1; index >= 0; index--) {
        const property = properties[index];
        if (
          propertyNode(property) &&
          propertyName(property.key, property.computed, scope) === field
        )
          return referencedNames(property.value, scope, seen);
      }
      return [];
    }
  }
  return referencedNames(object, scope, seen).flatMap((base) => memberNames(base, field));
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
    const field = propertyName(node.property, node.computed, scope);
    if (field !== null) return referencedMemberNames(node.object, field, scope, seen);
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
 * @returns {boolean}
 */
function reflectsGlobal(name, args, scope) {
  const [first, second, third] = args;
  if (name === callThrough)
    return referencedNames(first, scope).some(
      (target) =>
        (reflectors.has(target) || enumerators.has(target)) &&
        reflectsGlobal(target, args.slice(2), scope),
    );
  if (enumerators.has(name)) return refersToGlobal(first, scope);
  if (reflectors.has(name)) return second?.type !== "Literal" && refersToGlobal(first, scope);
  if (name.endsWith(".call"))
    return (
      (enumerators.has(name.slice(0, -5)) || third?.type !== "Literal") &&
      refersToGlobal(second, scope)
    );
  if (name.endsWith(".apply")) {
    const enumerates = enumerators.has(name.slice(0, -6));
    if (second?.type !== "ArrayExpression") return !enumerates && second !== undefined;
    const [target, key] = second.elements;
    return (enumerates || key?.type !== "Literal") && refersToGlobal(target, scope);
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
