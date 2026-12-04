import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { RefreshCw } from "lucide-react";
import { z } from "zod";

import { CreatorHeader } from "@/components/creator/creator-header";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/contexts/auth-context";
import { supabase } from "@/lib/supabase";

export const Route = createFileRoute("/creator/app-usage")({
  component: CreatorAppUsagePage,
});

function CreatorAppUsagePage() {
  const { user } = useAuth();
  const usage = useQuery({
    queryKey: ["creator-app-usage", user?.id],
    queryFn: async ({ signal }) => {
      const { data, error } = await supabase
        .rpc("get_creator_app_usage")
        .abortSignal(signal);
      if (error) throw error;
      return usageSchema.parse(data);
    },
    enabled: Boolean(user),
    staleTime: 60_000,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
  });
  const data = usage.data;
  const forbidden =
    usage.error && "code" in usage.error && usage.error.code === "42501";

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100">
      <CreatorHeader />
      <main className="mx-auto max-w-7xl space-y-6 px-4 py-8 sm:px-6">
        <header className="flex flex-wrap items-end justify-between gap-4 border-b border-slate-800 pb-6">
          <div>
            <p className="text-xs font-semibold tracking-widest text-sky-300 uppercase">
              Creator Console / Engagement
            </p>
            <h1 className="mt-2 text-3xl font-bold tracking-tight">
              App Usage
            </h1>
            <p className="mt-2 max-w-2xl text-sm text-slate-400">
              Unique accounts observed in the foreground on the native mobile
              app or the desktop dashboard. Dates use UTC.
            </p>
          </div>
          <Button
            variant="outline"
            className="border-slate-700 bg-slate-900 text-slate-100"
            disabled={usage.isFetching}
            onClick={() => void usage.refetch()}
          >
            <RefreshCw
              className={`mr-2 size-4 ${usage.isFetching ? "motion-safe:animate-spin" : ""}`}
              aria-hidden="true"
            />
            Refresh
          </Button>
        </header>
        {usage.isError && (
          <p
            role="alert"
            className="rounded-lg border border-rose-900 bg-rose-950/30 p-4 text-sm text-rose-200"
          >
            {forbidden
              ? "Creator access is required."
              : data
                ? "Refresh failed. Showing the last loaded data."
                : "Could not load app usage. Try refreshing."}
          </p>
        )}
        {usage.isPending && (
          <div
            role="status"
            aria-label="Loading app usage"
            className="space-y-6 motion-safe:animate-pulse"
          >
            <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
              {metricLabels.map((label) => (
                <div key={label} className="h-28 rounded-xl bg-slate-900" />
              ))}
            </div>
            <div className="h-56 rounded-xl bg-slate-900" />
          </div>
        )}
        {data && !forbidden && <UsageMetrics data={data} />}
      </main>
    </div>
  );
}

function UsageMetrics({ data }: { data: z.infer<typeof usageSchema> }) {
  if (!data.firstDay) {
    return (
      <p className={`${panel} p-6 text-sm text-slate-300`}>
        No activity recorded yet. Data will appear as users open updated apps.
      </p>
    );
  }
  const today = data.daily.at(-1);
  const yesterday = data.daily.at(-2);
  const totals = [
    today?.total,
    yesterday?.total,
    data.last7,
    data.last30.total,
  ];
  const max = Math.max(1, ...data.daily.map((day) => day.total));

  return (
    <>
      <dl className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {metricLabels.map((label, index) => (
          <div key={label} className={`${panel} p-4`}>
            <dt className="text-sm font-medium text-slate-400">{label}</dt>
            <dd className="mt-2 text-3xl font-semibold tabular-nums">
              {totals[index]?.toLocaleString() ?? "N/A"}
            </dd>
            <dd className="mt-1 text-xs text-slate-400">
              {index === 0
                ? `${data.today} · partial day`
                : index === 1
                  ? "Previous UTC day"
                  : "Unique accounts, including today"}
            </dd>
          </div>
        ))}
      </dl>
      <WeeklyRepeatUse platforms={data.weeklyPlatforms} />
      <section
        className={`${panel} space-y-4 p-4 sm:p-6`}
        aria-labelledby="usage-platforms"
      >
        <h2 id="usage-platforms" className="font-semibold">
          Platform reach{" "}
          <span className="ml-2 text-sm font-normal text-slate-400">
            Last 30 days
          </span>
        </h2>
        <dl className="grid grid-cols-3 gap-3">
          {(
            [
              ["Mobile", data.last30.mobile],
              ["Desktop", data.last30.desktop],
              ["Both", data.last30.both],
            ] as const
          ).map(([label, total]) => (
            <div key={label} className="border-l-2 border-sky-700 pl-3">
              <dt className="text-sm text-slate-400">{label}</dt>
              <dd className="text-2xl font-semibold tabular-nums">
                {total.toLocaleString()}
              </dd>
            </div>
          ))}
        </dl>
        <p className="text-xs text-slate-400">
          An account can appear on both platforms, but is counted only once in
          the combined totals.
        </p>
      </section>
      <section
        className={`${panel} space-y-4 p-4 sm:p-6`}
        aria-labelledby="usage-trend"
      >
        <h2 id="usage-trend" className="font-semibold">
          Daily active users{" "}
          <span className="ml-2 text-sm font-normal text-slate-400">
            Up to 30 days
          </span>
        </h2>
        {data.daily.length > 0 && (
          <svg
            className="h-32 w-full border-b border-slate-800"
            viewBox={`0 0 ${data.daily.length * 10} 100`}
            preserveAspectRatio="none"
            aria-hidden="true"
          >
            {data.daily.map((day, index) => (
              <rect
                key={day.day}
                x={index * 10 + 1}
                y={100 - (day.total / max) * 100}
                width={8}
                height={(day.total / max) * 100}
                className={
                  day.day === data.today ? "fill-sky-300" : "fill-sky-700"
                }
              />
            ))}
          </svg>
        )}
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm tabular-nums">
            <thead className="text-xs text-slate-400">
              <tr>
                {["Date (UTC)", "All", "Mobile", "Desktop", "Both"].map(
                  (label) => (
                    <th scope="col" key={label} className="px-2 py-2">
                      {label}
                    </th>
                  ),
                )}
              </tr>
            </thead>
            <tbody>
              {[...data.daily].reverse().map((day) => (
                <tr key={day.day} className="border-t border-slate-800/80">
                  <th
                    scope="row"
                    className="px-2 py-2 font-medium whitespace-nowrap"
                  >
                    {day.day}
                    {day.day === data.today && (
                      <span className="ml-2 text-xs text-sky-300">Partial</span>
                    )}
                  </th>
                  {[day.total, day.mobile, day.desktop, day.both].map(
                    (count, index) => (
                      <td key={index} className="px-2 py-2">
                        {count.toLocaleString()}
                      </td>
                    ),
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
      <p className="text-xs leading-relaxed text-slate-400">
        Earliest retained activity: {data.firstDay}. Windows with less history
        are partial. Older app versions, offline-only use, and apps left open
        past midnight without another foreground event may not be counted.
        Automated imports and sync do not count as app opens.
      </p>
    </>
  );
}

function WeeklyRepeatUse({
  platforms,
}: {
  platforms: z.infer<typeof usageSchema>["weeklyPlatforms"];
}) {
  return (
    <section
      className={`${panel} space-y-4 p-4 sm:p-6`}
      aria-labelledby="usage-repeat"
    >
      <h2 id="usage-repeat" className="font-semibold">
        Weekly repeat use{" "}
        <span className="ml-2 text-sm font-normal text-slate-400">
          Last 7 days
        </span>
      </h2>
      <div className="grid gap-3 sm:grid-cols-2">
        {(
          [
            ["desktop", "Desktop beta"],
            ["mobile", "Mobile"],
          ] as const
        ).map(([platform, label]) => {
          const { active, repeat } = platforms[platform];
          return (
            <div
              key={platform}
              className="rounded-lg border border-slate-800 bg-slate-950/50 p-4"
            >
              <h3 className="text-sm font-semibold text-slate-200">{label}</h3>
              <p className="mt-2 text-2xl font-semibold tabular-nums">
                {active.toLocaleString()}{" "}
                <span className="text-sm font-normal text-slate-400">
                  active
                </span>
              </p>
              <p className="mt-1 text-sm text-slate-300">
                {repeat.toLocaleString()} used it on 2+ days
                {active > 0 ? ` (${Math.round((repeat / active) * 100)}%)` : ""}
              </p>
            </div>
          );
        })}
      </div>
      <p className="text-xs text-slate-400">
        Repeat use counts distinct UTC days on the same platform. It is not
        signup-cohort retention.
      </p>
    </section>
  );
}

const metricLabels = [
  "Active today",
  "Active yesterday",
  "7-day active",
  "30-day active",
];
const panel = "rounded-xl border border-slate-800 bg-slate-900/50";
const count = z.number().int().nonnegative();
const weeklyCounts = z.object({ active: count, repeat: count });
const platformCounts = z.object({
  total: count,
  mobile: count,
  desktop: count,
  both: count,
});
const usageSchema = z.object({
  today: z.string(),
  firstDay: z.string().nullable(),
  last7: count,
  weeklyPlatforms: z.object({ desktop: weeklyCounts, mobile: weeklyCounts }),
  last30: platformCounts,
  daily: z.array(platformCounts.extend({ day: z.string() })),
});
