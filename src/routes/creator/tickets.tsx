import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";

export const Route = createFileRoute("/creator/tickets")({
  component: lazyRouteComponent(() => import("@/components/performance/creator-tickets-route-component"), "TicketsDashboardRouteComponent"),
});
