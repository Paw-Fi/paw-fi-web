import { corsHeaders } from "../shared/cors.ts";

// Retired: this route used to return and log every configured provider secret.
// It reads no environment and keeps the route inert until the deployment is removed.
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
  return new Response(
    JSON.stringify({
      error: "This endpoint is no longer available",
      code: "FEATURE_RETIRED",
    }),
    { status: 410, headers },
  );
});
