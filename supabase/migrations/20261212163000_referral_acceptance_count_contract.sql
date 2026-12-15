-- PROPOSAL ONLY. Preserve the active all-acceptances count contract.
-- Keep the existing signature and the service-role grant set by 20261212123500.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION public.get_or_create_referral_code(p_user_id uuid) RETURNS TABLE(code text, created_at timestamp with time zone, acceptance_count bigint)
    LANGUAGE plpgsql SECURITY DEFINER
    AS $$
DECLARE
    v_code TEXT;
    v_created_at TIMESTAMPTZ;
    v_count BIGINT;
BEGIN
    -- Try to get existing code
    SELECT rc.code, rc.created_at
    INTO v_code, v_created_at
    FROM public.referral_codes rc
    WHERE rc.user_id = p_user_id AND rc.is_active = true
    LIMIT 1;

    -- If no code exists, create one
    IF v_code IS NULL THEN
        v_code := public.generate_unique_referral_code();

        INSERT INTO public.referral_codes (user_id, code)
        VALUES (p_user_id, v_code)
        RETURNING public.referral_codes.created_at INTO v_created_at;
    END IF;

    -- Get acceptance count (ALL acceptances, not just completed)
    SELECT COUNT(*)
    INTO v_count
    FROM public.referral_acceptances ra
    WHERE ra.referrer_user_id = p_user_id;

    -- Return with explicit column aliases to avoid ambiguity
    RETURN QUERY SELECT v_code::TEXT AS code, v_created_at::TIMESTAMPTZ AS created_at, v_count::BIGINT AS acceptance_count;
END;
$$;
COMMIT;
