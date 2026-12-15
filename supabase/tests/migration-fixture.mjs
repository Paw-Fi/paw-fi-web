import { existsSync, readdirSync } from "node:fs";

const active = new URL("../migrations/", import.meta.url);
const archive = new URL("../migrations-archive/", import.meta.url);

// Test fixtures may read historical SQL. Runtime migration discovery uses the active directory only.
export function migrationFixtureURL(name) {
  const current = new URL(name, active);
  return existsSync(current) ? current : new URL(name, archive);
}

export function migrationFixtureNames() {
  return [...new Set([...readdirSync(archive), ...readdirSync(active)])]
    .filter((name) => name !== "20261205000000_production_schema_baseline.sql")
    .sort();
}
