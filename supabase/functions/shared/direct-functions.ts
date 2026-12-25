/**
 * Calls from one Edge Function to another that stay in this process: the
 * called function's own handler answers the same request with the same checks,
 * without a round trip and without waiting for a function that sleeps.
 */

type FunctionModule = { handler: (request: Request) => Promise<Response> };

/**
 * A `fetch` that hands `…/functions/v1/<name>` to the named handler, loaded
 * when it is first called, and leaves every other request to the network.
 */
export function directFunctionFetch(
  functions: Record<string, () => Promise<FunctionModule>>,
): typeof fetch {
  return async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    const name = new URL(url).pathname.split("/functions/v1/")[1];
    const load = name && Object.hasOwn(functions, name) ? functions[name] : null;
    if (!load) return await fetch(input, init);
    const { handler } = await load();
    return await handler(new Request(input, init));
  };
}
