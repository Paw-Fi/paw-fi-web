import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { getCorsHeaders } from "../shared/cors.ts";
import { withEdgeErrorReporting } from "../shared/edge-error-alert.ts";
import { recordEdgeErrorAffectedUser } from "../shared/edge-error-request-scope.ts";
import { supabaseSecretKey } from "../shared/supabase-keys.ts";

const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
const supabaseServiceRoleKey = supabaseSecretKey()!;

const supabase = createClient(supabaseUrl, supabaseServiceRoleKey);

interface CheckFeatureRequest {
  feature_key: string;
  user_id?: string;  // Optional: must be the authenticated user
  environment?: 'development' | 'staging' | 'production';
}

interface CheckFeatureResponse {
  enabled: boolean;
  feature_key: string;
  metadata?: any;
  error?: string;
}

serve(withEdgeErrorReporting('feature-flags-check', async (req) => {
  const origin = req.headers.get('origin') || '';
  const corsHeaders = getCorsHeaders(origin);

  // Handle CORS preflight
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  try {
    // Only allow POST requests
    if (req.method !== 'POST') {
      return new Response(
        JSON.stringify({ error: 'Method not allowed' }),
        {
          status: 405,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        }
      );
    }

    // Get the authorization header
    const authHeader = req.headers.get('Authorization');
    if (!authHeader) {
      return new Response(
        JSON.stringify({ error: 'No authorization header' }),
        {
          status: 401,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        }
      );
    }

    // Get the user from the JWT token
    const { data: { user }, error: authError } = await supabase.auth.getUser(
      authHeader.replace('Bearer ', '')
    );

    if (authError || !user) {
      return new Response(
        JSON.stringify({ error: 'Invalid or expired token' }),
        {
          status: 401,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        }
      );
    }
    recordEdgeErrorAffectedUser(user.id);

    // Parse request body. A flag is evaluated for the signed-in user only:
    // a user_id in the body must be theirs.
    let body: CheckFeatureRequest;
    try {
      body = ((await req.json()) ?? {}) as CheckFeatureRequest;
    } catch {
      return new Response(
        JSON.stringify({ error: 'Invalid JSON body' }),
        {
          status: 400,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        }
      );
    }
    const {
      feature_key,
      environment = 'production'
    } = body;
    if (body.user_id && body.user_id.toLowerCase() !== user.id.toLowerCase()) {
      return new Response(
        JSON.stringify({ error: 'user_id does not match the signed-in user' }),
        {
          status: 403,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        }
      );
    }
    const user_id = user.id;

    if (!feature_key) {
      return new Response(
        JSON.stringify({ error: 'feature_key is required' }),
        {
          status: 400,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        }
      );
    }

    // Call the is_feature_enabled database function
    const { data, error } = await supabase.rpc('is_feature_enabled', {
      feature_key,
      user_id,
      check_environment: environment
    });

    if (error) {
      console.error('Error checking feature flag:', error);
      return new Response(
        JSON.stringify({ error: 'Failed to check feature flag' }),
        {
          status: 500,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        }
      );
    }

    // Get additional metadata about the feature flag
    const { data: flagData } = await supabase
      .from('feature_flags')
      .select('metadata')
      .eq('key', feature_key)
      .single();

    const response: CheckFeatureResponse = {
      enabled: data as boolean,
      feature_key,
      metadata: flagData?.metadata || null
    };

    return new Response(
      JSON.stringify(response),
      {
        status: 200,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      }
    );

  } catch (error) {
    console.error('Unexpected error:', error);
    return new Response(
      JSON.stringify({ error: 'An unexpected error occurred' }),
      {
        status: 500,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      }
    );
  }
}));
