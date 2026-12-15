import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.7";
import { corsHeaders, withCors } from "../shared/cors.ts";
import { normalizeChatMessageWrite } from "../shared/chat-message-write.ts";

console.log(`Function "chat_sessions" up and running!`);

function messageWrites(value: unknown) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return null;

  const fallback = new Date().toISOString();
  const messages = [];
  for (const candidate of value) {
    const message = normalizeChatMessageWrite(candidate, fallback);
    if (!message) return null;
    messages.push(message);
  }
  return messages;
}

interface ErrorResponse {
  error: string;
  message?: string;
  details?: unknown;
}

type SupabaseClient = ReturnType<typeof createClient>;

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
function createSupabaseClient(
  supabaseUrl: string,
  supabaseKey: string,
): SupabaseClient {
  return createClient(supabaseUrl, supabaseKey, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
      detectSessionInUrl: false,
    },
    global: {
      headers: {
        "X-Client-Info": "moneko-chat-sessions-function",
      },
    },
  });
}

// Helper function to validate request body
async function parseRequestBody<T>(
  req: Request,
): Promise<{ data: T | null; error: Response | null }> {
  try {
    const text = await req.text();
    if (!text || text.trim() === "") {
      return { data: {} as T, error: null };
    }
    const data: unknown = JSON.parse(text);
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      return {
        data: null,
        error: createErrorResponse(400, "Expected a JSON object"),
      };
    }
    return { data: data as T, error: null };
  } catch {
    return {
      data: null,
      error: createErrorResponse(400, "Invalid JSON in request body"),
    };
  }
}

// Handle GET /chat_sessions or GET /chat_sessions/:id
async function handleGetSessions(
  supabase: SupabaseClient,
  userId: string,
  sessionId: string | undefined,
  headers: Record<string, string>,
  url: URL,
): Promise<Response> {
  try {
    // Get model parameter from query string
    let resolvedSessionId = sessionId;
    if (!resolvedSessionId) {
      const model = url.searchParams.get("model");
      if (model === null) {
        return createErrorResponse(404, "Chat session not found");
      }
      const { data: chatSession, error: chatSessionError } = await supabase
        .from("chat_sessions")
        .select("*")
        .eq("user_id", userId)
        .eq("model", model)
        .order("updated_at", { ascending: false })
        .single();
      if (chatSessionError || typeof chatSession?.id !== "string") {
        return createErrorResponse(
          404,
          "Chat session not found",
          chatSessionError,
        );
      }
      resolvedSessionId = chatSession.id;
    }
    const { data: chatSession, error: chatSessionError } = await supabase
      .from("chat_sessions")
      .select("*")
      .eq("id", resolvedSessionId)
      .eq("user_id", userId)
      .single();

    if (chatSessionError) {
      return createErrorResponse(
        404,
        "Chat session not found",
        chatSessionError,
      );
    }

    // Get the messages for this chat session
    const { data: messages, error: messagesError } = await supabase
      .from("chat_messages")
      .select("*")
      .eq("chat_session_id", resolvedSessionId)
      .order("timestamp", { ascending: true });

    if (messagesError) {
      return createErrorResponse(
        500,
        "Failed to fetch messages",
        messagesError,
      );
    }

    // Combine chat session with messages
    return new Response(
      JSON.stringify({
        ...chatSession,
        messages: messages || [],
      }),
      { status: 200, headers },
    );
  } catch (error) {
    console.error("Error in handleGetSessions:", error);
    return createErrorResponse(
      500,
      "Failed to get chat session",
      error instanceof Error ? error.message : "Unknown error",
    );
  }
}

// Handle POST /chat_sessions
async function handleCreateSession(
  supabase: SupabaseClient,
  userId: string,
  req: Request,
  headers: Record<string, string>,
): Promise<Response> {
  try {
    // Parse the request body
    const { data: requestData, error: parseError } = await parseRequestBody<{
      session_id?: string;
      model?: string;
      title?: string;
      messages?: unknown;
    }>(req);

    if (parseError) {
      return parseError;
    }

    // Generate a default session_id if one isn't provided
    const {
      session_id: sessionId = crypto.randomUUID(),
      model = "gemini-pro",
    } = requestData ?? {};
    const messages = messageWrites(requestData?.messages);
    if (
      !messages ||
      typeof sessionId !== "string" ||
      !sessionId.trim() ||
      typeof model !== "string" ||
      !model.trim()
    ) {
      return createErrorResponse(400, "Invalid chat session or messages");
    }

    const { data: newChatSession, error } = await supabase.rpc(
      "write_chat_session_v1",
      {
        p_actor_user_id: userId,
        p_existing_id: null,
        p_changes: { session_id: sessionId, model },
        p_messages: messages,
      },
    );
    if (error || !newChatSession) {
      console.error("Failed to create chat session:", error?.code);
      return createErrorResponse(500, "Failed to create chat session");
    }

    return new Response(JSON.stringify(newChatSession), {
      status: 201,
      headers,
    });
  } catch (error) {
    console.error("Error in handleCreateSession:", error);
    return createErrorResponse(
      500,
      "Failed to create chat session",
      error instanceof Error ? error.message : "Unknown error",
    );
  }
}

// Handle PUT /chat_sessions/:id
async function handleUpdateSession(
  supabase: SupabaseClient,
  userId: string,
  sessionId: string,
  req: Request,
  headers: Record<string, string>,
): Promise<Response> {
  try {
    // Parse the request body
    const { data: requestData, error: parseError } =
      await parseRequestBody<Record<string, unknown>>(req);

    if (parseError || !requestData) {
      return parseError || createErrorResponse(400, "Invalid request body");
    }

    const { messages: rawMessages, ...changes } = requestData;
    const messages = messageWrites(rawMessages);
    if (
      !messages ||
      Object.entries(changes).some(([field, value]) => {
        switch (field) {
          case "system_prompt":
            return false; // JSONB accepts any JSON value, including null.
          case "model":
          case "session_id":
          case "channel":
            return typeof value !== "string" || !value.trim();
          case "is_active":
            return typeof value !== "boolean";
          default:
            return true;
        }
      })
    ) {
      return createErrorResponse(
        400,
        "Invalid chat session update or messages",
      );
    }

    const { data: updatedSession, error } = await supabase.rpc(
      "write_chat_session_v1",
      {
        p_actor_user_id: userId,
        p_existing_id: sessionId,
        p_changes: changes,
        p_messages: messages,
      },
    );
    if (error) {
      if (["22P02", "23502", "23514"].includes(error.code)) {
        return createErrorResponse(400, "Invalid chat session update");
      }
      console.error("Failed to update chat session:", error.code);
      return createErrorResponse(500, "Failed to update chat session");
    }
    if (!updatedSession) {
      return createErrorResponse(
        404,
        "Chat session not found or access denied",
      );
    }

    return new Response(JSON.stringify(updatedSession), {
      status: 200,
      headers,
    });
  } catch (error) {
    console.error("Error in handleUpdateSession:", error);
    return createErrorResponse(
      500,
      "Failed to update chat session",
      error instanceof Error ? error.message : "Unknown error",
    );
  }
}

// Handle DELETE /chat_sessions/:id
async function handleDeleteSession(
  supabase: SupabaseClient,
  userId: string,
  sessionId: string,
  headers: Record<string, string>,
): Promise<Response> {
  try {
    // Check if the session exists and belongs to the user
    const { data: existingSession, error: fetchError } = await supabase
      .from("chat_sessions")
      .select("*")
      .eq("id", sessionId)
      .eq("user_id", userId)
      .single();

    if (fetchError || !existingSession) {
      return createErrorResponse(404, "Chat session not found");
    }

    // First, delete all messages in the session
    const { error: deleteMessagesError } = await supabase
      .from("chat_messages")
      .delete()
      .eq("chat_session_id", sessionId);

    if (deleteMessagesError) {
      console.error("Error deleting messages:", deleteMessagesError);
      // Continue with session deletion even if message deletion fails
    }

    // Delete the chat session
    const { error: deleteError } = await supabase
      .from("chat_sessions")
      .delete()
      .eq("id", sessionId);

    if (deleteError) {
      return createErrorResponse(
        500,
        "Failed to delete chat session",
        deleteError,
      );
    }

    return new Response(JSON.stringify({ success: true }), {
      status: 200,
      headers,
    });
  } catch (error) {
    console.error("Error in handleDeleteSession:", error);
    return createErrorResponse(
      500,
      "Failed to delete chat session",
      error instanceof Error ? error.message : "Unknown error",
    );
  }
}

// Main function handler
Deno.serve(
  withCors(async (req: Request) => {
    // Handle CORS preflight requests
    if (req.method === "OPTIONS") {
      return new Response("ok", { headers: corsHeaders });
    }

    try {
      // Validate environment variables
      const { supabaseUrl, supabaseKey } = validateEnv();
      const supabase = createSupabaseClient(supabaseUrl, supabaseKey);

      // Get the authorization header
      const authHeader = req.headers.get("Authorization");
      if (!authHeader) {
        return createErrorResponse(401, "Authorization header is required");
      }

      // Get the token from the header
      const token = authHeader.replace("Bearer ", "");
      if (!token) {
        return createErrorResponse(401, "Invalid token format");
      }

      // Verify the token and get the user
      const {
        data: { user },
        error: userError,
      } = await supabase.auth.getUser(token);
      if (userError || !user) {
        return createErrorResponse(401, "Invalid or expired token", userError);
      }

      const userId = user.id;
      const url = new URL(req.url);
      const pathParts = url.pathname.split("/").filter(Boolean);
      const sessionId = pathParts.length > 1 ? pathParts[1] : undefined;

      // Set common headers
      const headers = {
        ...corsHeaders,
        "Content-Type": "application/json",
      };

      // Route the request based on HTTP method and path
      switch (req.method) {
        case "GET":
          return handleGetSessions(supabase, userId, sessionId, headers, url);
        case "POST":
          return handleCreateSession(supabase, userId, req, headers);
        case "PUT":
          if (!sessionId) {
            return createErrorResponse(
              400,
              "Session ID is required for updates",
            );
          }
          return handleUpdateSession(supabase, userId, sessionId, req, headers);
        case "DELETE":
          if (!sessionId) {
            return createErrorResponse(
              400,
              "Session ID is required for deletion",
            );
          }
          return handleDeleteSession(supabase, userId, sessionId, headers);
        default:
          return createErrorResponse(
            405,
            `Method ${req.method} not allowed`,
            null,
            {
              ...corsHeaders,
              Allow: "GET, POST, PUT, DELETE, OPTIONS",
            },
          );
      }
    } catch (error) {
      console.error("Unhandled error in chat_sessions function:", error);
      return createErrorResponse(
        500,
        "Internal server error",
        error instanceof Error ? error.message : "Unknown error",
      );
    }
  }),
);
