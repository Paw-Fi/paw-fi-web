// The definition of a database function before a migration replaced it, to run
// both on the same data.
import { readFileSync } from "node:fs";

/** `signature` is the text up to the opening bracket, e.g. "public.f(". */
export function previousDefinition(file, signature) {
  const sql = readFileSync(
    new URL(`../../supabase/migrations/${file}`, import.meta.url),
    "utf8",
  );
  const start = sql
    .toLowerCase()
    .lastIndexOf(`create or replace function ${signature.toLowerCase()}`);
  if (start < 0) throw new Error(`${signature} is not defined in ${file}`);
  const open = /\bas (\$\w*\$)/i.exec(sql.slice(start));
  const body = start + open.index + open[0].length;
  return sql.slice(start, sql.indexOf(open[1], body) + open[1].length) + ";";
}

/** The same numbers in every run: `random(n)` is 0 to n - 1. */
export function numbers(seed) {
  let state = seed;
  return (below) => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return Math.floor((state / 2147483648) * below);
  };
}
