// Applies the PostgREST filters a handler sends through the scripted Supabase
// client of verify-harness.mjs (request.filters) to seeded rows, for the
// operators the handlers under test use: eq, is, in, gte, lte, not, or (with
// nested and()), range. Unknown operators fail the test.
function splitTopLevel(text) {
  const parts = [];
  let depth = 0;
  let current = "";
  for (const character of text) {
    if (character === "(") depth++;
    if (character === ")") depth--;
    if (character === "," && depth === 0) {
      parts.push(current);
      current = "";
    } else current += character;
  }
  if (current) parts.push(current);
  return parts;
}

function compare(actual, operator, expected) {
  switch (operator) {
    case "eq":
      return actual != null && String(actual) === String(expected);
    case "is":
      return expected === null || expected === "null"
        ? actual == null
        : actual === (String(expected) === "true");
    case "in":
      return actual != null && expected.map(String).includes(String(actual));
    case "gte":
      return actual != null && String(actual) >= String(expected);
    case "lte":
      return actual != null && String(actual) <= String(expected);
    default:
      throw new Error(`Unsupported operator ${operator}`);
  }
}

function matches(row, condition) {
  if (condition.startsWith("and(")) {
    return splitTopLevel(condition.slice(4, -1)).every((part) => matches(row, part));
  }
  const [column, operator, ...rest] = condition.split(".");
  const value = rest.join(".");
  return compare(row[column], operator, operator === "in" ? value.slice(1, -1).split(",") : value);
}

export function applyPostgrestFilters(rows, filters) {
  let result = rows;
  let range = null;
  for (const [method, ...args] of filters) {
    if (method === "or") {
      result = result.filter((row) => splitTopLevel(args[0]).some((part) => matches(row, part)));
    } else if (method === "not") {
      result = result.filter((row) => !compare(row[args[0]], args[1], args[2]));
    } else if (["eq", "is", "in", "gte", "lte"].includes(method)) {
      result = result.filter((row) => compare(row[args[0]], method, args[1]));
    } else if (method === "range") {
      range = args;
    } else if (method !== "order" && method !== "limit") {
      throw new Error(`Unsupported filter ${method}`);
    }
  }
  return {
    data: range ? result.slice(range[0], range[1] + 1) : result,
    count: result.length,
    error: null,
  };
}
