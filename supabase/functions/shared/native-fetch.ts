// Takes the place of `@supabase/node-fetch` (see import_map.json). The Supabase
// client only falls back to that package where `fetch` is missing, which is
// never the case here, but every function loaded its 310 kB at start.
export default globalThis.fetch;
export const Headers = globalThis.Headers;
export const Request = globalThis.Request;
export const Response = globalThis.Response;
