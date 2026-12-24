import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer, runnerImport } from "vite";

test("the financial profile and Essentials route modules load without contacting a backend", async (t) => {
  const testEnv = {
    VITE_SUPABASE_URL: "http://127.0.0.1:1",
    VITE_SUPABASE_ANON_KEY: "local-module-test",
  };
  for (const [key, value] of Object.entries(testEnv)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  const network = t.mock.method(globalThis, "fetch", () => {
    throw new Error("Route modules must not contact a backend during import");
  });
  // Components import the generated translation modules.
  const { module: i18n } = await runnerImport(
    fileURLToPath(new URL("../src/i18n/vite-plugin.ts", import.meta.url)),
  );
  const server = await createServer({
    plugins: [i18n.i18nPlugin()],
    configFile: false,
    envFile: false,
    resolve: {
      alias: {
        "@": fileURLToPath(new URL("../src", import.meta.url)),
        "@assets": fileURLToPath(new URL("../src/assets", import.meta.url)),
      },
    },
    server: { middlewareMode: true },
    appType: "custom",
  });
  try {
    const profile = await server.ssrLoadModule(
      "/src/components/performance/financial-profile-settings-route-component.tsx",
    );
    assert.equal(typeof profile.FinancialProfileSettingsRouteComponent, "function");
    const essentials = await server.ssrLoadModule("/src/routes/dashboard/essentials/index.tsx");
    assert(essentials.Route);
    assert.equal(network.mock.callCount(), 0);
  } finally {
    await server.close();
  }
});
