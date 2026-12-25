import { reportEdgeFunctionErrorInBackground } from "./edge-error-alert.ts";

/**
 * Calls from one Edge Function to another that stay in this process: the
 * called function's own handler answers the same request with the same checks,
 * without a round trip and without waiting for a function that sleeps.
 */

type FunctionModule = { handler: (request: Request) => Promise<Response> };

/**
 * A `fetch` that hands `…/functions/v1/<name>` to the named handler, loaded
 * when it is first called, and leaves every other request to the network. So
 * does a handler that cannot be loaded: nothing has been sent by then.
 */
export function directFunctionFetch(
  functions: Record<string, () => Promise<FunctionModule>>,
): typeof fetch {
  return async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    const name = new URL(url).pathname.split("/functions/v1/")[1];
    const load = name && Object.hasOwn(functions, name) ? functions[name] : null;
    if (!load) return await fetch(input, init);
    let direct: FunctionModule;
    try {
      direct = await load();
    } catch (error) {
      reportEdgeFunctionErrorInBackground({
        functionName: name,
        error,
        severity: "warning",
        code: "DIRECT_CALL_UNAVAILABLE",
        phase: "load_handler",
        recovery: "degraded",
      });
      return await fetch(input, init);
    }
    return await direct.handler(new Request(input, init));
  };
}
