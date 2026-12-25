// Files the Mobile app bundles as assets (pubspec.yaml) and Git ignores, so a
// fresh checkout of moneko-mobile has none. Without them Flutter cannot build
// the bundle of any test ("No file or variants found for asset").
import { existsSync } from "node:fs";
import { join } from "node:path";

export const mobileBuildInputs = ["dotenv-dev", "dotenv-prod"];

/** What to tell the operator when one is missing; null when all are there. */
export function missingMobileBuildInputs(mobileRoot) {
  const missing = mobileBuildInputs.filter((name) => !existsSync(join(mobileRoot, name)));
  if (missing.length === 0) return null;
  return `${missing.map((name) => `moneko-mobile/${name}`).join(" and ")} missing: the app bundles ${missing.length === 1 ? "it" : "them"} ` +
    "and Git ignores them. Copy moneko-mobile/.env.example to each missing name (any values will do: " +
    "the contract takes the local backend's address from its environment), then run again.";
}
