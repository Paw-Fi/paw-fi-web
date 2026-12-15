import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.7";
import { corsHeaders, withCors } from "../shared/cors.ts";
import { normalizeChatMessageWrite } from "../shared/chat-message-write.ts";

console.log(`Function "chat_messages" up and running!`);

// Define types for our data
interface Message {
  id?: string;
  chat_session_id: string;
  content: string;
  role: "user" | "assistant";
  metadata?: Record<string, unknown>;
  created_at?: string;
  updated_at?: string;
}

interface ErrorResponse {
  error: string;
  message?: string;
  details?: unknown;
}

// Helper function to create error response
function createErrorResponse(
  status: number,
  error: string,
  details?: unknown,
  headers: Record<string, string> = {
    ...corsHeaders,
    "Content-Type": "application/json",
  },
): Response {
  const response: ErrorResponse = { error };

  if (details) {
    response.details = details;
    console.error(`Error (${status}): ${error}`, details);
  } else {
    console.error(`Error (${status}): ${error}`);
  }

  return new Response(JSON.stringify(response), { status, headers });
}

// Helper function to validate required environment variables
function validateEnv(): { supabaseUrl: string; supabaseKey: string } {
  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const supabaseKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");

  if (!supabaseUrl || !supabaseKey) {
    throw new Error(
      "Missing required environment variables: SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set",
    );
  }

  return { supabaseUrl, supabaseKey };
}

// Create and configure Supabase client
function createSupabaseClient(supabaseUrl: string, supabaseKey: string) {
  return createClient(supabaseUrl, supabaseKey, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
      detectSessionInUrl: false,
    },
    global: {
      headers: {
        "X-Client-Info": "moneko-chat-messages-function",
      },
    },
  });
}

// Main function handler
Deno.serve(
  withCors(async (req: Request) => {
    try {
      // Handle CORS preflight requests
      if (req.method === "OPTIONS") {
        return new Response("ok", {
          headers: { ...corsHeaders },
        });
      }

      // Add CORS headers to all responses
      const headers = {
        ...corsHeaders,
        "Content-Type": "application/json",
      };

      // Log the request for debugging
      console.log(`[${new Date().toISOString()}] ${req.method} ${req.url}`);

      // Validate request method
      if (req.method !== "GET" && req.method !== "POST") {
        return createErrorResponse(
          405,
          "Method not allowed",
          `Method ${req.method} not allowed for this endpoint`,
          { ...headers, Allow: "GET, POST, OPTIONS" },
        );
      }

      // Get the authorization header from the request
      const authHeader = req.headers.get("Authorization");
      if (!authHeader) {
        return createErrorResponse(401, "No authorization header provided");
      }

      // Get the JWT token from the authorization header
      const token = authHeader.replace("Bearer ", "").trim();
      if (!token) {
        return createErrorResponse(401, "Invalid token format");
      }

      // Validate environment variables
      const { supabaseUrl, supabaseKey } = validateEnv();

      // Create a Supabase client with the service role key
      const supabase = createSupabaseClient(supabaseUrl, supabaseKey);

      // Get the user from the JWT token
      const {
        data: { user },
        error: userError,
      } = await supabase.auth.getUser(token);
      if (userError || !user) {
        return createErrorResponse(401, "Invalid or expired token", userError);
      }

      // Get the request method and URL
      const { method } = req;
      const url = new URL(req.url);
      const path = url.pathname.split("/").filter(Boolean);
      const chatSessionId = path[1]; // /chat_messages/:chat_session_id

      // Handle different HTTP methods
      switch (method) {
        case "GET":
          // Get all messages for a chat_session_id
          if (!chatSessionId) {
            return createErrorResponse(400, "Chat session ID is required");
          }

          try {
            // Verify the user owns this chat_session_id
            const { data: chat_session_id, error: chat_session_idError } =
              await supabase
                .from("chat_sessions")
                .select("*")
                .eq("id", chatSessionId)
                .eq("user_id", user.id)
                .single();

            if (chat_session_idError || !chat_session_id) {
              return createErrorResponse(
                404,
                "Conversation not found or access denied",
              );
            }

            // Get the messages for this chat_session_id
            const { data: messages, error: messagesError } = await supabase
              .from("chat_messages")
              .select("*")
              .eq("chat_session_id", chatSessionId)
              .order("timestamp", { ascending: true });

            if (messagesError) {
              return createErrorResponse(
                500,
                "Failed to fetch messages",
                messagesError,
              );
            }

            // Always return an array (empty if no messages)
            return new Response(JSON.stringify(messages ?? []), {
              status: 200,
              headers,
            });
          } catch (error) {
            console.error("Error in GET /chat_messages:", error);
            return createErrorResponse(500, "Internal server error", error);
          }

        case "POST":
          try {
            let body: unknown;
            try {
              body = await req.json();
            } catch {
              return createErrorResponse(400, "Invalid JSON in request body");
            }
            const message = normalizeChatMessageWrite(
              body,
              new Date().toISOString(),
            );
            if (!message?.content) {
              return createErrorResponse(400, "Invalid chat message");
            }
            const { chat_session_id, metadata = {} } = body as Record<
              string,
              unknown
            >;
            if (
              typeof chat_session_id !== "string" ||
              !chat_session_id.trim()
            ) {
              return createErrorResponse(400, "A chat_session_id is required");
            }
            if (
              metadata !== null &&
              (typeof metadata !== "object" || Array.isArray(metadata))
            ) {
              return createErrorResponse(
                400,
                "metadata must be an object or null",
              );
            }

            // Verify the user owns this chat_session_id
            const { data: chat_session_idToAddTo, error: verifyError } =
              await supabase
                .from("chat_sessions")
                .select("*")
                .eq("id", chat_session_id)
                .eq("user_id", user.id)
                .single();

            if (verifyError?.code === "22P02") {
              return createErrorResponse(400, "Invalid chat_session_id");
            }
            if (verifyError || !chat_session_idToAddTo) {
              return createErrorResponse(
                404,
                "Conversation not found or access denied",
              );
            }

            // Add the message
            const { data: newMessage, error: addError } = await supabase
              .from("chat_messages")
              .insert({
                chat_session_id,
                ...message,
                metadata,
              })
              .select()
              .single();

            if (addError) {
              console.error("Failed to add chat message:", addError.code);
              return createErrorResponse(500, "Failed to add message");
            }

            // Update the chat_session_id's updated_at timestamp
            const { error: updateError } = await supabase
              .from("chat_sessions")
              .update({ updated_at: new Date().toISOString() })
              .eq("id", chat_session_id);

            if (updateError) {
              console.error(
                "Error updating chat_session_id timestamp:",
                updateError,
              );
            }

            return new Response(JSON.stringify(newMessage), {
              status: 201,
              headers,
            });
          } catch (error) {
            console.error("Error in POST /chat_messages:", error);
            return createErrorResponse(500, "Internal server error", error);
          }

        default:
          return new Response(JSON.stringify({ error: "Method not allowed" }), {
            status: 405,
            headers,
          });
      }
    } catch (error) {
      console.error("Unhandled error in chat_messages function:", error);
      return createErrorResponse(500, "Internal server error", error);
    }
  }),
);
