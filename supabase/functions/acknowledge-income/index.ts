// Supabase Edge Function: acknowledge-income
// Allows household members to acknowledge/confirm income entries
// Supports one-tap acknowledgement for transparency and trust
//
// The acknowledger is the signed-in user. A userId in the body is only a
// claim that must name that user (shared/body-named-caller.ts). Another
// user's Personal income and another member's restricted income do not exist
// for the acknowledger (shared/transaction-privacy.ts).

import { corsHeaders, withCors } from "../shared/cors.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.7";
import { resolveBodyNamedCaller } from "../shared/body-named-caller.ts";
import { isPrivateToAnotherMember } from "../shared/transaction-privacy.ts";
import { withEdgeErrorReporting } from "../shared/edge-error-alert.ts";
import { supabaseSecretKey } from "../shared/supabase-keys.ts";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function sanitizeUuid(value?: string | null): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  return UUID_REGEX.test(trimmed) ? trimmed : null;
}

interface RequestBody {
  userId?: string; // Optional; when present it must be the signed-in user
  incomeId: string; // Income transaction ID to acknowledge
}

const incomeNotFound = () =>
  new Response(
    JSON.stringify({ error: 'Income transaction not found' }),
    { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
  );

Deno.serve(withEdgeErrorReporting('acknowledge-income', withCors(async (req: Request) => {
  // Handle CORS preflight
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  try {
    // Validate request method
    if (req.method !== 'POST') {
      return new Response(
        JSON.stringify({ error: 'Method not allowed. Use POST.' }),
        { status: 405, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // Parse request body
    const body: RequestBody = await req.json();

    console.log('[acknowledge-income] Incoming request:', {
      userId: body.userId,
      incomeId: body.incomeId,
    });

    // Validate required fields. The body userId is optional and never
    // trusted on its own: the caller is resolved from the request below.
    const bodyUserId = sanitizeUuid(body.userId);
    if (body.userId && !bodyUserId) {
      return new Response(
        JSON.stringify({ error: 'Valid userId is required' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    const incomeId = sanitizeUuid(body.incomeId);
    if (!incomeId) {
      return new Response(
        JSON.stringify({ error: 'Valid incomeId is required' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // Get environment variables
    const SUPABASE_URL = Deno.env.get('SUPABASE_URL');
    const SUPABASE_SERVICE_ROLE_KEY = supabaseSecretKey();

    if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
      return new Response(
        JSON.stringify({ error: 'Server configuration error' }),
        { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
      auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false },
      global: { headers: { 'X-Client-Info': 'moneko-acknowledge-income' } },
    });

    // A signed-in user acknowledges as themselves; the internal service names
    // the user it acts for.
    const caller = await resolveBodyNamedCaller(req, supabase, {
      bodyUserId,
    });
    if (!caller.ok) {
      return new Response(
        JSON.stringify({ error: caller.error }),
        { status: caller.status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }
    const userId = caller.userId;
    if (!userId) {
      return new Response(
        JSON.stringify({ error: 'Valid userId is required' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    const { data: incomeOwner, error: incomeError } = await supabase
      .from('expenses')
      .select('user_id, household_id, privacy_scope, category, amount_cents, currency')
      .eq('id', incomeId)
      .is('deleted_at', null)
      .maybeSingle();

    if (incomeError) {
      console.error('[acknowledge-income] Error reading income:', incomeError);
      return new Response(
        JSON.stringify({ error: 'Failed to acknowledge income', details: incomeError.message }),
        { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // Another user's Personal income and another member's restricted income
    // do not exist for the acknowledger, exactly like a missing one.
    if (
      !incomeOwner ||
      (!incomeOwner.household_id && incomeOwner.user_id !== userId) ||
      isPrivateToAnotherMember(incomeOwner, userId)
    ) {
      return incomeNotFound();
    }

    // Use the database function for acknowledgement
    const { data, error } = await supabase.rpc('acknowledge_transaction', {
      p_transaction_id: incomeId,
      p_user_id: userId,
    });

    if (error) {
      console.error('[acknowledge-income] Error acknowledging income:', error);

      // Outside the Space, the income does not exist for the caller: the
      // same answer as an unknown id, so an id cannot be probed.
      if (error.message?.includes('not a member')) {
        return incomeNotFound();
      }

      if (error.message?.includes('not found')) {
        return incomeNotFound();
      }

      return new Response(
        JSON.stringify({ error: 'Failed to acknowledge income', details: error.message }),
        { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    console.log('[acknowledge-income] Income acknowledged successfully');

    // Fetch updated income record to return
    const { data: income } = await supabase
      .from('expenses')
      .select('id, acknowledged_by')
      .eq('id', incomeId)
      .is('deleted_at', null)
      .single();

    // Create notification for income owner. A restricted income reaches this
    // point only when its owner acknowledges it, and owners are not notified.
    if (incomeOwner.household_id && incomeOwner.user_id !== userId) {
      // Get acknowledger name
      let acknowledgerName = 'Someone';
      const { data: appUser } = await supabase
        .from('users')
        .select('full_name')
        .eq('id', userId)
        .maybeSingle();
      if (appUser?.full_name && String(appUser.full_name).trim().length > 0) {
        acknowledgerName = appUser.full_name as string;
      }

      // Only for the owner, while they are in the Space: to everybody else the
      // push would say that somebody has seen "your" income.
      const { data: ownerMembership } = await supabase
        .from('household_members')
        .select('user_id')
        .eq('household_id', incomeOwner.household_id)
        .eq('user_id', incomeOwner.user_id)
        .maybeSingle();
      if (ownerMembership) {
        await supabase.from('notification_events').insert({
          household_id: incomeOwner.household_id,
          user_id: incomeOwner.user_id,
          event_type: 'income_acknowledged',
          payload: {
            expense_id: incomeId,
            actor_user_id: userId,
            expense_data: {
              acknowledger_name: acknowledgerName,
              category: incomeOwner.category,
              amount_cents: incomeOwner.amount_cents,
              currency: incomeOwner.currency,
            },
          },
        });
      }
    }

    return new Response(
      JSON.stringify({
        success: true,
        data: {
          incomeId: incomeId,
          acknowledgedBy: income?.acknowledged_by || [],
          acknowledgedAt: new Date().toISOString(),
        },
        message: 'Income acknowledged successfully',
      }),
      { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );

  } catch (error) {
    console.error('[acknowledge-income] Error:', error);
    return new Response(
      JSON.stringify({
        success: false,
        error: 'Failed to acknowledge income',
        details: error instanceof Error ? error.message : String(error)
      }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }
})));
