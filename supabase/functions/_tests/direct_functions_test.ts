/// <reference lib="deno.ns" />

import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { directFunctionFetch } from "../shared/direct-functions.ts";
import {
  type EdgeErrorRecord,
  setEdgeErrorTransportForTests,
} from "../shared/edge-error-alert.ts";

const base = "https://project.test/functions/v1";

Deno.test("a call to a listed function is answered by its handler with the same request, everything else goes over the network", async () => {
  const network: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = ((input: string | URL | Request) => {
    network.push(input instanceof Request ? input.url : String(input));
    return Promise.resolve(new Response("network"));
  }) as typeof fetch;
  const seen: Array<Record<string, unknown>> = [];
  let loads = 0;
  try {
    const call = directFunctionFetch({
      "save-thing": () => {
        loads++;
        return Promise.resolve({
          handler: async (request) => {
            seen.push({
              url: request.url,
              method: request.method,
              key: request.headers.get("X-Moneko-Internal-Key"),
              body: await request.json(),
            });
            return new Response(JSON.stringify({ success: false }), {
              status: 409,
              headers: { "Content-Type": "application/json" },
            });
          },
        });
      },
    });
    assertEquals(loads, 0, "a handler is loaded when it is first called");
    const init = {
      method: "POST",
      headers: { "X-Moneko-Internal-Key": "key" },
      body: JSON.stringify({ amount: "١٢٫٥" }),
    };
    for (const input of [
      `${base}/save-thing`,
      new URL(`${base}/save-thing`),
      new Request(`${base}/save-thing`, init),
    ]) {
      const response = await call(input, input instanceof Request ? undefined : init);
      assertEquals(response.status, 409);
      assertEquals(await response.json(), { success: false });
    }
    assertEquals(
      seen,
      Array(3).fill({
        url: `${base}/save-thing`,
        method: "POST",
        key: "key",
        body: { amount: "١٢٫٥" },
      }),
    );
    assertEquals(network, []);

    const elsewhere = [
      `${base}/other-function`,
      `${base}/toString`,
      `${base}/save-thing-else`,
      "https://project.test/rest/v1/save-thing",
      "https://project.test/rest/v1/expenses?select=*&id=eq.1",
    ];
    for (const url of elsewhere) {
      assertEquals(await (await call(url)).text(), "network");
    }
    assertEquals(network, elsewhere);
    assertEquals(seen.length, 3);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

Deno.test("a handler that cannot be loaded is called over the network once, with the same request, and reported", async () => {
  const network: Array<{ url: string; body: string }> = [];
  const reports: EdgeErrorRecord[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    network.push({ url: request.url, body: await request.text() });
    return Response.json({ success: true });
  }) as typeof fetch;
  setEdgeErrorTransportForTests((record) => {
    reports.push(record);
    return Promise.resolve();
  });
  try {
    const call = directFunctionFetch({
      // What a deployed function answers when a file was not uploaded.
      "save-thing": () =>
        Promise.reject(new TypeError("Module not found: save-thing/handler.ts")),
    });
    const response = await call(`${base}/save-thing`, {
      method: "POST",
      body: JSON.stringify({ amount: 12.5 }),
    });
    assertEquals(await response.json(), { success: true });
    assertEquals(network, [
      { url: `${base}/save-thing`, body: JSON.stringify({ amount: 12.5 }) },
    ]);
    while (!reports.length) await new Promise((resolve) => setTimeout(resolve, 5));
    assertEquals(
      reports.map(({ functionName, code, severity }) => ({ functionName, code, severity })),
      [{ functionName: "save-thing", code: "DIRECT_CALL_UNAVAILABLE", severity: "warning" }],
    );
  } finally {
    globalThis.fetch = originalFetch;
    setEdgeErrorTransportForTests(null);
  }
});
