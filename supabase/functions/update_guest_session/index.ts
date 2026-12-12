import { serve } from "https://deno.land/std@0.177.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.7.1";
import { corsHeaders, withCors } from "../shared/cors.ts";
import { resolveBodyNamedCaller } from "../shared/body-named-caller.ts";

serve(withCors(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  try {
    const supabase = createClient(
      Deno.env.get("SUPABASE_URL") ?? "",
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? ""
    );

    const { sessionId, userId: bodyUserId } = await req.json();

    if (!sessionId) {
      return new Response(
        JSON.stringify({ error: "Session ID is required" }),
        {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        }
      );
    }

    // The guest session moves into the signed-in user's own account only; a
    // userId in the body is a claim that must name that user.
    const caller = await resolveBodyNamedCaller(req, supabase, {
      isAssistantRequest: false,
      bodyUserId: typeof bodyUserId === "string" ? bodyUserId : null,
    });
    if (!caller.ok) {
      return new Response(
        JSON.stringify({ error: caller.error }),
        {
          status: caller.status,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        }
      );
    }
    const userId = caller.userId;
    if (!userId) {
      return new Response(
        JSON.stringify({ error: "User ID is required" }),
        {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        }
      );
    }

    // Update the chat session to associate it with the authenticated user
    const { error: updateSessionError } = await supabase
      .from('chat_sessions')
      .update({ user_id: userId })
      .eq('id', sessionId)
      .is('user_id', null); // Only update if it's currently a guest session

    if (updateSessionError) {
      console.error('Error updating guest session:', updateSessionError);
      return new Response(
        JSON.stringify({ error: "Failed to update session" }),
        {
          status: 500,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        }
      );
    }

    // Also update any guest courses associated with this session
    const { error: updateCoursesError } = await supabase
      .from('user_courses')
      .update({ 
        user_id: userId,
        session_id: null // Clear session_id since we now have user_id
      })
      .eq('session_id', sessionId)
      .is('user_id', null); // Only update if it's currently a guest course

    if (updateCoursesError) {
      console.error('Error updating guest courses:', updateCoursesError);
      // Don't fail the entire request, just log the error
      // The session update was successful
    }

    return new Response(
      JSON.stringify({ success: true }),
      {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      }
    );
  } catch (error) {
    console.error('Error in update_guest_session:', error);
    return new Response(
      JSON.stringify({ error: "Internal server error" }),
      {
        status: 500,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      }
    );
  }
}));
