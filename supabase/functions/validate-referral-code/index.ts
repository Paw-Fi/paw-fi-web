import { serve } from 'https://deno.land/std@0.168.0/http/server.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.3'
import { getCorsHeaders } from '../shared/cors.ts'
import {
  reportEdgeFunctionError,
  withEdgeErrorReporting,
} from '../shared/edge-error-alert.ts'
import { supabaseSecretKey } from '../shared/supabase-keys.ts';

const supabase = createClient(
  Deno.env.get('SUPABASE_URL') ?? '',
  supabaseSecretKey() ?? '',
  {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
    },
  }
)

serve(withEdgeErrorReporting('validate-referral-code', async (req) => {
  const origin = req.headers.get('origin') || ''
  const corsHeaders = getCorsHeaders(origin)

  try {
    // Handle CORS preflight
    if (req.method === 'OPTIONS') {
      return new Response(null, { status: 200, headers: corsHeaders })
    }

    // Only allow POST requests
    if (req.method !== 'POST') {
      return new Response(JSON.stringify({ error: 'Method not allowed' }), {
        status: 405,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }

    // Public endpoint: a malformed body is a client error, not a failure.
    const { code } = (await req.json().catch(() => null)) ?? {}

    if (!code || typeof code !== 'string') {
      return new Response(JSON.stringify({ error: 'Invalid code parameter' }), {
        status: 400,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }

    console.log('Validating referral code:', code)

    // Look up the referral code
    const { data: referralCode, error: codeError } = await supabase
      .from('referral_codes')
      .select('id, user_id, is_active')
      .eq('code', code.toUpperCase())
      .maybeSingle()

    if (codeError) {
      console.error('Error looking up referral code:', codeError)
      await reportEdgeFunctionError({
        functionName: 'validate-referral-code',
        error: codeError,
        code: 'REFERRAL_CODE_LOOKUP_FAILED',
        phase: 'lookup_referral_code',
      })
      return new Response(JSON.stringify({ error: 'Failed to validate code' }), {
        status: 500,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }

    if (!referralCode) {
      return new Response(
        JSON.stringify({
          valid: false,
          error: 'Invalid referral code',
        }),
        {
          status: 200,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        }
      )
    }

    if (!referralCode.is_active) {
      return new Response(
        JSON.stringify({
          valid: false,
          error: 'This referral code is no longer active',
        }),
        {
          status: 200,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        }
      )
    }

    // Get referrer user details
    const { data: referrer, error: userError } = await supabase
      .from('users')
      .select('id, email, full_name')
      .eq('id', referralCode.user_id)
      .single()

    if (userError || !referrer) {
      console.error('Error fetching referrer:', userError)
      // A missing referrer is a stale code; a query failure refuses a valid one.
      if (userError && userError.code !== 'PGRST116') {
        await reportEdgeFunctionError({
          functionName: 'validate-referral-code',
          error: userError,
          code: 'REFERRAL_REFERRER_LOOKUP_FAILED',
          phase: 'fetch_referrer',
        })
      }
      return new Response(
        JSON.stringify({
          valid: false,
          error: 'Invalid referral code',
        }),
        {
          status: 200,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        }
      )
    }

    // Mask email for privacy (e.g., j***e@example.com)
    const maskEmail = (email: string | null): string => {
      if (!email) return 'A Moneko user'
      const [local, domain] = email.split('@')
      if (!local || !domain) return email
      if (local.length <= 2) return `${local[0]}*@${domain}`
      const masked = `${local[0]}${'*'.repeat(Math.max(1, local.length - 2))}${local[local.length - 1]}`
      return `${masked}@${domain}`
    }

    return new Response(
      JSON.stringify({
        valid: true,
        referrer: {
          userId: referrer.id,
          email: maskEmail(referrer.email),
          fullName: referrer.full_name || 'A Moneko user',
        },
      }),
      {
        status: 200,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      }
    )
  } catch (error) {
    console.error('Error in validate-referral-code:', error)
    return new Response(
      JSON.stringify({ error: 'Internal server error' }),
      {
        status: 500,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      }
    )
  }
}))
