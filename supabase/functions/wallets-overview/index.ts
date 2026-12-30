import { handler } from "./handler.ts";

// The function itself is in handler.ts, so other functions can call it
// directly instead of over the network.
Deno.serve((req) => handler(req));
