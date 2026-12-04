import { createClient } from "@supabase/supabase-js";
import { forbidden, isInternalCaller } from "../_shared/internal-caller.ts";
import { endPush, startPush, type ReminderWords } from "./reminder-push.ts";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface HabitDue {
  id: string;
  title: string;
  emoji: string | null;
  user_id: string;
  notification_prefs: {
    quiet_start?: string;
    quiet_end?: string;
    enabled?: boolean;
    habit_reminders?: boolean;
  } | null;
  timezone: string;
  /** The day the reminder is for: the day before, for 23:50 reminded at midnight (058). */
  reminder_date?: string;
}

/** A habit whose time is up today with nothing logged (061). */
interface HabitEnded extends HabitDue {
  partner_count: number;
}

/** The habits column that records each reminder, so a day's goes out once. */
type SentColumn = "last_reminder_date" | "last_end_reminder_date";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function isInQuietHours(
  prefs: HabitDue["notification_prefs"],
  timezone: string,
): boolean {
  if (!prefs?.quiet_start || !prefs?.quiet_end) return false;

  try {
    const now = new Date();
    const formatter = new Intl.DateTimeFormat("en-US", {
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
      timeZone: timezone,
    });
    const currentTime = formatter.format(now); // "HH:MM"

    const start = prefs.quiet_start;
    const end = prefs.quiet_end;

    // Handle overnight quiet hours (e.g. 22:00 - 07:00)
    if (start > end) {
      return currentTime >= start || currentTime < end;
    }

    return currentTime >= start && currentTime < end;
  } catch {
    return false;
  }
}

/**
 * Today's date (YYYY-MM-DD) in the given timezone — the same local date
 * get_habits_due_for_reminder compares last_reminder_date against.
 */
function localDateKey(timezone: string): string {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone: timezone }).format(new Date());
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

/** Invoke send-push; resolves true only when the push was delivered. */
async function sendPush(
  supabaseUrl: string,
  payload: { title: string; body: string; url: string; type: string; user_id: string },
): Promise<boolean> {
  try {
    const res = await fetch(`${supabaseUrl}/functions/v1/send-push`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")}`,
      },
      body: JSON.stringify({
        title: payload.title,
        body: payload.body,
        url: payload.url,
        type: payload.type,
        user_id: payload.user_id,
      }),
    });
    if (!res.ok) {
      console.error(`send-push failed (${res.status}): ${await res.text()}`);
    }
    return res.ok;
  } catch (err) {
    console.error("Failed to invoke send-push:", err);
    return false;
  }
}

// ---------------------------------------------------------------------------
// Edge Function handler
// ---------------------------------------------------------------------------

Deno.serve(async (req) => {
  // Only this project's own machinery calls this: cron, by way of
  // invoke_edge_function() (055). The gateway checks nothing (verify_jwt is
  // off), so the caller's key is checked here. See _shared/internal-caller.ts.
  if (!(await isInternalCaller(req, Deno.env))) return forbidden();

  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
  const supabase = createClient(supabaseUrl, serviceRoleKey);

  const checkTs = new Date().toISOString();
  const [started, ended] = await Promise.all([
    supabase.rpc("get_habits_due_for_reminder", { check_ts: checkTs }),
    supabase.rpc("get_habits_due_for_end_reminder", { check_ts: checkTs }),
  ]);

  if (started.error) {
    console.error("get_habits_due_for_reminder RPC error:", started.error);
  }
  if (ended.error) {
    console.error("get_habits_due_for_end_reminder RPC error:", ended.error);
  }
  // One failing doesn't hold back the other's reminders.
  if (started.error && ended.error) {
    return new Response(JSON.stringify({ error: started.error.message }), { status: 500 });
  }

  const startedHabits = (started.data ?? []) as HabitDue[];
  // A window shorter than a quarter hour starts and ends in one run. Its
  // start goes out now, and its end on the next.
  const startingNow = new Set(startedHabits.map((h) => h.id));
  const endedHabits = ((ended.data ?? []) as HabitEnded[]).filter(
    (h) => !startingNow.has(h.id),
  );

  // Collect push tasks, respecting quiet hours
  const pushTasks: Array<{
    habitId: string;
    column: SentColumn;
    reminderDate: string;
    fn: () => Promise<boolean>;
  }> = [];

  const addTask = (
    habit: HabitDue,
    column: SentColumn,
    words: ReminderWords,
    type: string,
  ) => {
    if (isInQuietHours(habit.notification_prefs, habit.timezone)) return;

    pushTasks.push({
      habitId: habit.id,
      column,
      // Before 058 the RPC returned no date; today's local date was its day.
      reminderDate: habit.reminder_date ?? localDateKey(habit.timezone),
      fn: () =>
        sendPush(supabaseUrl, {
          ...words,
          url: "/main/dashboard",
          type,
          user_id: habit.user_id,
        }),
    });
  };

  for (const habit of startedHabits) {
    addTask(habit, "last_reminder_date", startPush(habit), "habit_reminder");
  }
  for (const habit of endedHabits) {
    addTask(
      habit,
      "last_end_reminder_date",
      endPush(habit, habit.partner_count),
      // The type is the notification's tag, and a push whose tag is already in
      // the tray replaces that one without a sound. Each habit has its own, so
      // none is swallowed by another's.
      `habit_unlogged:${habit.id}`,
    );
  }

  // Send in batches of 50 concurrent requests, tracking which were delivered.
  // A failed push is neither counted nor recorded, so it isn't taken as sent.
  const BATCH_SIZE = 50;
  let sent = 0;
  // Delivered habit IDs, grouped by the column that records the reminder and
  // the local date it was for
  const delivered = new Map<string, { column: SentColumn; date: string; ids: string[] }>();

  for (let i = 0; i < pushTasks.length; i += BATCH_SIZE) {
    const batch = pushTasks.slice(i, i + BATCH_SIZE);
    const results = await Promise.allSettled(batch.map((t) => t.fn()));
    for (let j = 0; j < results.length; j++) {
      const result = results[j];
      if (result.status === "fulfilled" && result.value) {
        sent++;
        const { column, reminderDate: date, habitId } = batch[j];
        const key = `${column} ${date}`;
        const group = delivered.get(key) ?? { column, date, ids: [] };
        group.ids.push(habitId);
        delivered.set(key, group);
      }
    }
  }

  // Record the reminder under the local date it was for, not UTC — the RPC
  // dedups against that date, so a UTC date that has already rolled over
  // (evenings in the Americas) would suppress the next day's reminder.
  for (const { column, date, ids } of delivered.values()) {
    await supabase.from("habits").update({ [column]: date }).in("id", ids);
  }

  return new Response(
    JSON.stringify({ ok: true, checked: startedHabits.length + endedHabits.length, sent }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
});
