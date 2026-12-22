-- Owner decision (2026-12-22): an invite is only as good as its creator's
-- current role. Accepting one never looked at who created it, so an admin the
-- owner had demoted or removed could rejoin as admin through a link they had
-- made earlier, or let others in.
--
-- The invite is now refused with the existing final code INVALID_STATUS when
-- its creator could no longer create it: they were demoted to member, were
-- removed, or left. The invite itself is not changed, so it works again if
-- the creator is made an admin again before it expires or is revoked.
-- households-validate-invite applies the same rule.
--
-- The function is the 20261205000000 definition with only that check added.
-- Replacing it keeps its owner and its service_role-only EXECUTE grant.

create or replace function public.households_accept_invite_v1(p_token text, p_user_id uuid) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  v_invite public.invites%rowtype;
  v_member public.household_members%rowtype;
  v_member_created boolean := false;
  v_creator_may_invite boolean;
begin
  if p_user_id is null or p_token is null or btrim(p_token) = '' then
    return jsonb_build_object('success', false, 'error_code', 'INVALID_REQUEST');
  end if;

  -- Who may create an invite, member or admin alike: a current Space owner or
  -- admin (households-create-invite). The share lock holds that role until the
  -- new membership commits: a demotion, removal or leave that is already under
  -- way is waited for and then seen, and a later one waits for this accept.
  -- Taken before the invite lock because deleting an account or a Space
  -- cascades to memberships before invites.
  perform 1
    from public.household_members creator
    join public.invites invite
      on invite.household_id = creator.household_id and invite.inviter_id = creator.user_id
    where invite.token = p_token and creator.role in ('owner', 'admin')
    for share of creator;
  v_creator_may_invite := found;

  -- Shares the row lock used by revocation and expire_old_invites UPDATEs.
  select * into v_invite from public.invites where token = p_token for update;
  if not found then
    return jsonb_build_object('success', false, 'error_code', 'NOT_FOUND');
  end if;

  if v_invite.status = 'accepted' then
    -- Preserve legacy accepted-link retries, including after original expiry.
    if not v_invite.is_reusable and v_invite.invited_user_id = p_user_id then
      select * into v_member from public.household_members
        where household_id = v_invite.household_id and user_id = p_user_id;
      if found then
        return jsonb_build_object('success', true, 'household_id', v_invite.household_id,
          'member_id', v_member.id, 'member_created', false,
          'invite_id', v_invite.id, 'inviter_id', v_invite.inviter_id);
      end if;
    end if;
    return jsonb_build_object('success', false, 'error_code', 'ACCEPTED');
  end if;
  if v_invite.status = 'revoked' then
    return jsonb_build_object('success', false, 'error_code', 'REVOKED');
  end if;
  -- Use the real clock AFTER acquiring the lock, not transaction start time.
  if v_invite.status = 'expired' or
      (v_invite.expires_at is not null and v_invite.expires_at <= clock_timestamp()) then
    return jsonb_build_object('success', false, 'error_code', 'EXPIRED');
  end if;
  if v_invite.status <> 'pending' then
    return jsonb_build_object('success', false, 'error_code', 'INVALID_STATUS');
  end if;
  if exists (select 1 from public.households
      where id = v_invite.household_id and is_portfolio = true) then
    return jsonb_build_object('success', false, 'error_code', 'PRIVATE_SPACE');
  end if;

  select * into v_member from public.household_members
    where household_id = v_invite.household_id and user_id = p_user_id;
  if not found then
    -- Someone already inside is unaffected; only a new membership needs an
    -- invite whose creator could still issue it.
    if not v_creator_may_invite then
      return jsonb_build_object('success', false, 'error_code', 'INVALID_STATUS');
    end if;
    -- The unique household/user key also arbitrates acceptance through DIFFERENT links.
    insert into public.household_members(household_id, user_id, role)
      values (v_invite.household_id, p_user_id, v_invite.invited_role)
      on conflict (household_id, user_id) do nothing
      returning * into v_member;
    v_member_created := found;
    if not v_member_created then
      select * into strict v_member from public.household_members
        where household_id = v_invite.household_id and user_id = p_user_id;
    end if;
  end if;

  if v_member_created and not v_invite.is_reusable then
    update public.invites set status = 'accepted', invited_user_id = p_user_id,
      accepted_at = clock_timestamp() where id = v_invite.id;
  end if;

  return jsonb_build_object('success', true, 'household_id', v_invite.household_id,
    'member_id', v_member.id, 'member_created', v_member_created,
    'invite_id', v_invite.id, 'inviter_id', v_invite.inviter_id);
end;
$$;
