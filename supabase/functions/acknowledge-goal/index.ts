import { corsHeaders } from "../shared/cors.ts";

Deno.serve((request) => {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders });
  }
  const headers = { ...corsHeaders, "Content-Type": "application/json" };
  if (request.method !== "POST") {
    return new Response(JSON.stringify({ error: "Method Not Allowed" }), {
      status: 405,
      headers: { ...headers, Allow: "POST, OPTIONS" },
    });
  }
  // Goals is retired. Keep this route inert until the legacy deployment is removed.
  return new Response(
    JSON.stringify({
      error: "Goal acknowledgements are no longer available",
      code: "FEATURE_RETIRED",
    }),
    { status: 410, headers },
  );
});
