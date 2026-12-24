import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { inEnglish } from "./support/i18n.mjs";

const source = inEnglish(
  readFileSync(
    new URL(
      "../src/components/performance/changelog-route-component.tsx",
      import.meta.url,
    ),
    "utf8",
  ),
);

test("changelog defaults to mobile and offers separate desktop releases", () => {
  const mobile = source
    .split("const mobileChangelogsMessages: ChangelogEntry[] = [")[1]
    ?.split("const desktopChangelogsMessages: ChangelogEntry[] = [")[0];
  const desktop = source
    .split("const desktopChangelogsMessages: ChangelogEntry[] = [")[1]
    ?.split("export function ChangelogRouteComponent()")[0];

  assert.ok(mobile?.includes('version: "6.0.3"'));
  assert.ok(mobile.includes('version: "6.0.0"'));
  assert.ok(desktop?.includes('version: "6.0.3"'));
  assert.ok(source.includes('React.useState("mobile")'));
  assert.ok(
    source.includes(
      'platform === "desktop" ? desktopChangelogs : mobileChangelogs',
    ),
  );
  assert.ok(
    source.includes('<TabsTrigger value="mobile">Mobile updates</TabsTrigger>'),
  );
  assert.ok(
    source.includes(
      '<TabsTrigger value="desktop">Desktop updates</TabsTrigger>',
    ),
  );
  assert.ok(source.includes("`changelog-version-${changelog.version}`"));
});
