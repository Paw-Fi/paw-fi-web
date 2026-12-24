import { createFileRoute, redirect } from "@tanstack/react-router";

/** Links into the old web dashboard (bookmarks, emails) land on its home page. */
export const Route = createFileRoute("/dashboard/$")({
  beforeLoad: () => {
    throw redirect({ to: "/dashboard", replace: true });
  },
});
