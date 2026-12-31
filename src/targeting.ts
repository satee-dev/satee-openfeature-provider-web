import type { EvaluationContext } from "@openfeature/web-sdk";

/** Turns a flag on for callers whose `attribute` is one of `values` or, when `inList`, is a list that holds one. */
export type Rule = { readonly attribute: string; readonly inList: boolean; readonly values: ReadonlySet<string> };

const ATTRIBUTE = /^[A-Za-z_][\w-]{0,63}$/;

export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** What `value` holds under `name`, or undefined unless it is an object with that one member. */
export const onlyMember = (value: unknown, name: string): unknown =>
  isObject(value) && Object.keys(value).length === 1 && Object.hasOwn(value, name) ? value[name] : undefined;

const isValue = (value: unknown): value is string => typeof value === "string" && value !== "";

function toRule(variable: unknown, values: unknown, inList: boolean): Rule | undefined {
  const attribute = onlyMember(variable, "var");
  if (typeof attribute !== "string" || !ATTRIBUTE.test(attribute)) return;
  if (!Array.isArray(values) || values.length === 0 || !values.every(isValue)) return;
  return { attribute, inList, values: new Set(values) };
}

const pairOf = (condition: unknown, operator: string): unknown[] => {
  const operands = onlyMember(condition, operator);
  return Array.isArray(operands) && operands.length === 2 ? operands : [];
};

// {"===": [{"var": ""}, VALUE]}
function comparedValue(comparison: unknown): unknown {
  const [entry, value] = pairOf(comparison, "===");
  return onlyMember(entry, "var") === "" ? value : undefined;
}

// Either {"in": [{"var": ATTR}, VALUES]} or {"some": [{"merge": [{"var": ATTR}]}, {"or": COMPARISONS}]}.
function readCondition(condition: unknown): Rule | undefined {
  const [variable, values] = pairOf(condition, "in");
  if (variable !== undefined) return toRule(variable, values, false);
  const [list, test] = pairOf(condition, "some");
  const merged = onlyMember(list, "merge");
  const comparisons = onlyMember(test, "or");
  if (!Array.isArray(merged) || merged.length !== 1 || !Array.isArray(comparisons)) return;
  return toRule(merged[0], comparisons.map(comparedValue), true);
}

/** Reads the conditions of a targeted flag, each followed by "on"; undefined if there is none or one is not exact. */
export function readRules(branches: unknown[]): Rule[] | undefined {
  const rules: Rule[] = [];
  for (let i = 0; i < branches.length; i += 2) {
    const rule = readCondition(branches[i]);
    if (!rule || branches[i + 1] !== "on") return;
    rules.push(rule);
  }
  return rules.length > 0 ? rules : undefined;
}

export function matches({ attribute, inList, values }: Rule, context: EvaluationContext): boolean {
  // Only what the caller passed: every object inherits names such as `constructor`.
  const actual: unknown = Object.hasOwn(context, attribute) ? context[attribute] : undefined;
  if (typeof actual === "string") return values.has(actual);
  return inList && Array.isArray(actual) && actual.some((entry) => values.has(entry));
}
