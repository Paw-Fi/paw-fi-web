import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import * as apple from "https://esm.sh/@apple/app-store-server-library@2.0.0?target=deno";
import * as own from "../shared/app-store-values.ts";

Deno.test("Moneko's App Store values are the ones of Apple's library", () => {
  const names = Object.keys(own) as Array<keyof typeof own>;
  assertEquals(names.length, 5);
  for (const name of names) {
    const values = own[name] as Record<string, unknown>;
    const reference = apple[name] as unknown as Record<string, unknown>;
    for (const key of Object.keys(values)) {
      assertEquals(values[key], reference[key], `${name}.${key}`);
    }
  }
});
