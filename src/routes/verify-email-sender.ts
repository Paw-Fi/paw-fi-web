import { createFileRoute } from "@tanstack/react-router";
import type {} from "@tanstack/react-start";
import { supabaseUrl } from "@/lib/supabase";
import { senderVerificationPage } from "@/server/sender-verification-page";

export const Route = createFileRoute("/verify-email-sender")({
  server: {
    handlers: {
      GET: () => senderVerificationPage(supabaseUrl),
    },
  },
});
