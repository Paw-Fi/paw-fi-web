/// <reference lib="deno.ns" />

// Supabase Edge Function: expense-daily-nudges
// Sends at-most-once-per-local-day encouragement to log an expense.
// Runs hourly via pg_cron and triggers only around a target local hour.

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.7";
import { corsHeaders } from "../shared/cors.ts";
import {
  reportEdgeFunctionError,
  withEdgeErrorReporting,
} from "../shared/edge-error-alert.ts";
import { isServiceRoleRequest } from "../shared/notification-delivery.ts";
import { getLocalDate, getLocalTimeMinutes } from "../shared/timezone.ts";
import { supabaseSecretKey } from "../shared/supabase-keys.ts";

/** Somebody who may be reminded, with everything the rules below ask for. */
interface ReminderPerson {
  user_id: string;
  preferred_timezone: string | null;
  last_created_at: string | null;
  last_amount_cents: number | null;
  last_currency: string | null;
  last_category: string | null;
  last_source: string | null;
  last_raw_text: string | null;
  reminder_count: number | string | null;
  last_reminder_at: string | null;
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isTransientTransportError(error: unknown) {
  const message = String(
    (error as { message?: string })?.message || "",
  ).toLowerCase();
  return (
    message.includes("error sending request") ||
    message.includes("fetch failed") ||
    message.includes("connection reset") ||
    message.includes("timed out") ||
    message.includes("bad gateway") ||
    message.includes("error code 502") ||
    message.includes("cloudflare")
  );
}

async function runWithRetry<T>(
  run: () => PromiseLike<{ data: T | null; error: unknown }>,
  maxAttempts = 2,
) {
  let lastResult: RetryResult<T> = {
    data: null,
    error: new Error("Unknown query failure"),
    attempts: 0,
  };

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const result = (await run()) as { data: T | null; error: unknown };
    lastResult = {
      ...result,
      attempts: attempt,
    };
    if (!result.error) return lastResult;

    if (!isTransientTransportError(result.error) || attempt === maxAttempts) {
      return lastResult;
    }

    await sleep(120 * attempt);
  }

  return lastResult;
}

interface RetryResult<T> {
  data: T | null;
  error: unknown;
  attempts: number;
}

function getLocalHM(tz: string, date: Date) {
  const minutes = getLocalTimeMinutes(tz, date);
  return { hour: Math.floor(minutes / 60), minute: minutes % 60 };
}

function strHash(s: string) {
  let h = 0;
  for (let i = 0; i < s.length; i++) {
    h = (h << 5) - h + s.charCodeAt(i);
    h |= 0;
  }
  return Math.abs(h);
}

function inQuiet(hour: number, quietStart: number, quietEnd: number) {
  if (quietStart === quietEnd) return false;
  if (quietStart < quietEnd) {
    return hour >= quietStart && hour < quietEnd;
  }
  return hour >= quietStart || hour < quietEnd;
}

function computeTargetHour(
  userId: string,
  tz: string,
  date: Date,
  allowed: number[],
  quietStart: number,
  quietEnd: number,
) {
  const localDate = getLocalDate(tz, date);
  const baseIdx =
    strHash(`${userId}:${localDate}`) % Math.max(1, allowed.length);
  let idx = baseIdx;
  for (let i = 0; i < allowed.length; i++) {
    const hour = allowed[idx % allowed.length];
    if (!inQuiet(hour, quietStart, quietEnd)) return hour;
    idx++;
  }
  return allowed[baseIdx];
}

function findNearestAllowedHour(target: number, allowed: number[]) {
  if (!allowed.length) return target;
  let best = allowed[0];
  let bestDist = Math.abs(best - target);
  for (const h of allowed) {
    const d = Math.abs(h - target);
    if (d < bestDist) {
      best = h;
      bestDist = d;
    }
  }
  return best;
}

Deno.serve(withEdgeErrorReporting("expense-daily-nudges", async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (req.method !== "POST") {
    return new Response(JSON.stringify({ error: "Method not allowed" }), {
      status: 405,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }

  const SUPABASE_URL = Deno.env.get("SUPABASE_URL");
  const SUPABASE_SERVICE_ROLE_KEY = supabaseSecretKey();
  const SUPABASE_SECRET_KEYS = Deno.env.get("SUPABASE_SECRET_KEYS");
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
    return new Response(JSON.stringify({ error: "Server not configured" }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }

  if (
    !isServiceRoleRequest(
      req,
      SUPABASE_SERVICE_ROLE_KEY,
      SUPABASE_SECRET_KEYS,
    )
  ) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), {
      status: 401,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }

  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
      detectSessionInUrl: false,
    },
    global: { headers: { "X-Client-Info": "moneko-expense-daily-nudges" } },
  });

  // Best-effort single-runner guard to avoid overlapping cron invocations.
  // If the lock functions are missing (during rollout), we continue without the guard.
  const advisoryLockKey = 6020900001;
  let lockHeld = false;
  try {
    const { data: acquired, error: lockErr } = await supabase.rpc(
      "try_advisory_lock",
      { p_key: advisoryLockKey },
    );
    if (lockErr) {
      console.warn(
        "[expense-daily-nudges] advisory lock error (continuing)",
        lockErr,
      );
    } else if (acquired === false) {
      return new Response(
        JSON.stringify({ ok: true, skipped: "already_running" }),
        {
          status: 200,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    } else {
      lockHeld = true;
    }
  } catch (e) {
    console.warn("[expense-daily-nudges] advisory lock threw (continuing)", e);
  }

  try {
    let body: any = {};
    try {
      body = await req.json().catch(() => ({}));
    } catch {}

    const now = new Date();
    const runStartedAt = now.toISOString();
    const allowedHours: number[] = Array.isArray(body.allowedHours)
      ? (body.allowedHours as any[])
          .map((x) => Number(x))
          .filter((h) => Number.isFinite(h) && h >= 0 && h <= 23)
      : [9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20];
    const quietStart = Number.isFinite(Number(body.quietStart))
      ? Number(body.quietStart)
      : 22;
    const quietEnd = Number.isFinite(Number(body.quietEnd))
      ? Number(body.quietEnd)
      : 8;
    const minHoursBetween = Number(body.minHoursBetween ?? 168);
    const slotMins = Math.min(60, Math.max(1, Number(body.slotMins ?? 60))); // 60 = top-of-hour, set 15/30 if cron supports
    const slotCount = Math.max(1, Math.floor(60 / slotMins));

    const quietSinceIso = new Date(
      now.getTime() - minHoursBetween * 60 * 60 * 1000,
    ).toISOString();
    const statsLookbackDays = 30;
    const softPauseAfter = 4;
    const softPauseDays = 7;
    const hardPauseAfter = 6;
    const statsSinceIso = new Date(
      now.getTime() - statsLookbackDays * 24 * 60 * 60 * 1000,
    ).toISOString();

    // Everybody who neither logged an expense nor got this reminder since
    // `quietSinceIso`: the only ones who can be due now. Only the 5,000 newest
    // accounts, as before: the API never answered with more contacts.
    const {
      data: people,
      error: peopleErr,
      attempts: peopleAttempts,
    } = await runWithRetry<ReminderPerson[]>(
      () =>
        supabase.rpc("get_log_expense_reminder_people_v1", {
          p_people: 5000,
          p_quiet_since: quietSinceIso,
          p_stats_since: statsSinceIso,
        }),
      3,
    );
    const runContext = {
      runStartedAt,
      peopleCount: people?.length ?? 0,
      minHoursBetween,
      slotMins,
      quietStart,
      quietEnd,
      allowedHoursCount: allowedHours.length,
      quietSinceIso,
      statsSinceIso,
    };

    if (peopleErr) {
      // Nobody is reminded without knowing about recent reminders. The next run
      // tries again: everybody's time matches two runs.
      console.error("[expense-daily-nudges] people load error", peopleErr);
      const isTransient = isTransientTransportError(peopleErr);
      await reportEdgeFunctionError({
        functionName: "expense-daily-nudges",
        error: peopleErr,
        severity: isTransient ? "warning" : "error",
        code: "NUDGE_PEOPLE_LOAD_FAILED",
        phase: "load_people",
        retryable: isTransient,
        persistence: "not_persisted",
        context: {
          step: "load_people",
          attempts: peopleAttempts,
          ...runContext,
        },
      });
      return new Response(
        JSON.stringify({ error: "Failed to load the people to remind" }),
        {
          status: 500,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    let toInsert: any[] = [];
    let scanned = 0;
    let skippedHour = 0;
    let cadenceSkipped = 0;
    let softPauseSkipped = 0;

    for (const person of people ?? []) {
      scanned++;
      const userId = person.user_id;
      const tz = person.preferred_timezone || "UTC";
      const { hour: localHour, minute: localMinute } = getLocalHM(tz, now);

      let inactivityDays = 9999;
      let anchorHour: number | null = null;
      let anchorSlot: number = 0;
      const lastExpenseAt = person.last_created_at;
      if (lastExpenseAt) {
        const lastTs = new Date(lastExpenseAt).getTime();
        inactivityDays = Math.max(
          1,
          Math.floor((now.getTime() - lastTs) / (1000 * 60 * 60 * 24)),
        );
        // derive local hour/min from last expense
        const lastHM = getLocalHM(tz, new Date(lastExpenseAt));
        anchorHour = findNearestAllowedHour(lastHM.hour, allowedHours);
        const baseSlot = Math.floor(lastHM.minute / slotMins);
        const jitterSlots =
          strHash(`${userId}:${getLocalDate(tz, now)}:slot`) % slotCount;
        anchorSlot = (baseSlot + jitterSlots) % slotCount;
      }

      const reminderCount = Number(person.reminder_count || 0);
      if (reminderCount >= softPauseAfter && person.last_reminder_at) {
        const lastReminderTs = new Date(person.last_reminder_at).getTime();
        const lastExpenseTs = lastExpenseAt
          ? new Date(lastExpenseAt).getTime()
          : null;
        const hasPostReminderExpense =
          lastExpenseTs !== null && lastExpenseTs > lastReminderTs;
        if (!hasPostReminderExpense) {
          // Stop sending entirely after repeated ignored reminders.
          if (reminderCount >= hardPauseAfter) {
            softPauseSkipped++;
            continue;
          }
          const daysSinceLastReminder =
            (now.getTime() - lastReminderTs) / (1000 * 60 * 60 * 24);
          if (daysSinceLastReminder < softPauseDays) {
            softPauseSkipped++;
            continue;
          }
        }
      }

      // Determine today's target hour and slot
      let targetHour =
        anchorHour ??
        computeTargetHour(userId, tz, now, allowedHours, quietStart, quietEnd);
      // roll forward if target falls in quiet hours
      if (inQuiet(targetHour, quietStart, quietEnd)) {
        const startIdx = allowedHours.indexOf(targetHour);
        for (let i = 1; i <= allowedHours.length; i++) {
          const h = allowedHours[(startIdx + i) % allowedHours.length];
          if (!inQuiet(h, quietStart, quietEnd)) {
            targetHour = h;
            break;
          }
        }
      }
      const localSlot = Math.floor(localMinute / slotMins);
      const targetSlot =
        anchorHour != null
          ? anchorSlot
          : strHash(`${userId}:${getLocalDate(tz, now)}:slot`) % slotCount;
      // Accept target slot OR the next slot to create a 30-min effective window
      const slotMatch =
        localSlot === targetSlot || localSlot === (targetSlot + 1) % slotCount;
      if (localHour !== targetHour || !slotMatch) {
        skippedHour++;
        continue;
      }

      // Weekly cadence only:
      // - never-logged users: weekly (day-of-month pivot)
      // - logged users: every 7th inactivity day
      let shouldSend = false;
      if (!lastExpenseAt) {
        // Never logged: weekly (use day-of-month pivot)
        const dom = Number(getLocalDate(tz, now).slice(-2));
        shouldSend = dom % 7 === 0;
      } else {
        shouldSend = inactivityDays % 7 === 0;
      }

      if (!shouldSend) {
        cadenceSkipped++;
        continue;
      }

      const localDate = getLocalDate(tz, now);
      const payload: Record<string, any> = {
        user_id: userId,
        local_date: localDate,
        timezone: tz,
        inactivity_days: inactivityDays,
        quiet_start: quietStart,
        quiet_end: quietEnd,
      };

      if (person.last_amount_cents != null)
        payload.last_amount_cents = person.last_amount_cents;
      if (person.last_currency) payload.last_currency = person.last_currency;
      if (person.last_category) payload.last_category = person.last_category;
      if (person.last_source) payload.last_source = person.last_source;
      if (person.last_raw_text) payload.last_raw_text = person.last_raw_text;

      toInsert.push({
        user_id: userId,
        event_type: "log_expense_reminder",
        // DB-backed idempotency key: at most one per user/event_type/local_date
        local_date: localDate,
        payload,
      });
    }

    let inserted = 0;
    if (toInsert.length) {
      const { data: insertedRows, error: insertErr } = await supabase
        .from("notification_events")
        .insert(toInsert, {
          ignoreDuplicates: true,
        } as any)
        .select("id");
      if (insertErr) {
        console.error("[expense-daily-nudges] insert error", insertErr);
        await reportEdgeFunctionError({
          functionName: "expense-daily-nudges",
          error: insertErr,
          code: "NUDGE_INSERT_FAILED",
          phase: "insert_notifications",
          persistence: "not_persisted",
          context: {
            step: "insert_notifications",
            operation: "insert_notification_events",
            toInsertCount: toInsert.length,
            scanned,
            skippedHour,
            cadenceSkipped,
            softPauseSkipped,
            ...runContext,
          },
        });
      } else {
        inserted = insertedRows?.length || 0;
      }
    }

    return new Response(
      JSON.stringify({
        ok: true,
        scanned,
        inserted,
        skipped: {
          hour: skippedHour,
          cadence: cadenceSkipped,
          softPause: softPauseSkipped,
        },
      }),
      {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      },
    );
  } catch (error) {
    await reportEdgeFunctionError({
      functionName: "expense-daily-nudges",
      error,
      code: "NUDGE_RUN_FAILED",
      phase: "unhandled",
      context: {
        step: "unhandled",
        operation: "handler_top_level",
        lockHeld,
      },
    });
    return new Response(
      JSON.stringify({ error: "Failed to process daily nudges" }),
      {
        status: 500,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      },
    );
  } finally {
    if (lockHeld) {
      try {
        await supabase.rpc("advisory_unlock", { p_key: advisoryLockKey });
      } catch (e) {
        console.warn("[expense-daily-nudges] advisory unlock threw", e);
      }
    }
  }
}));
