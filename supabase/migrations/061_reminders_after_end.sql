-- ============================================================
-- 061_reminders_after_end.sql — a reminder once a habit's time is up
-- ============================================================
--
-- A habit's owner was reminded when it started and never again. After its
-- end only partners heard, so one nobody follows went by in silence.
--
-- get_habits_due_for_end_reminder lists the habits whose window has closed
-- today, on the owner's clock, with nothing logged. habit-reminders asks it
-- on every quarter-hourly run and sends each habit's owner one push a day.
-- Any run between the end and midnight can send it, so one held back by
-- quiet hours or a failed push goes out on a later run. Past midnight the
-- day is over and it is too late to check in for it, so nothing is sent.
--
-- A day counts as get_missed_habits (048) counts it. partner_count comes back
-- with each row because the push names partners only when there are some.
--
-- habit-reminders must be deployed with this migration. The new one without
-- it still sends the reminders at the start.

ALTER TABLE public.habits
  ADD COLUMN IF NOT EXISTS last_end_reminder_date DATE;

COMMENT ON COLUMN public.habits.last_end_reminder_date IS
  'The owner''s local date they were last reminded after the window closed. Set by habit-reminders once the push is delivered, cleared when the timing changes.';

-- 048's body, re-arming this reminder too.
CREATE OR REPLACE FUNCTION public.note_timing_change()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.time_window IS DISTINCT FROM OLD.time_window
     OR NEW.frequency IS DISTINCT FROM OLD.frequency
     OR NOT public.same_days(NEW.schedule->'days', OLD.schedule->'days') THEN
    NEW.timing_changed_at := now();
    -- Today's reminders go out again at the new times, if those are still to
    -- come. A time already past is not reminded today either way.
    NEW.last_reminder_date := NULL;
    NEW.last_end_reminder_date := NULL;
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION public.get_habits_due_for_end_reminder(check_ts TIMESTAMPTZ DEFAULT now())
RETURNS TABLE (
  id UUID,
  title TEXT,
  emoji TEXT,
  user_id UUID,
  notification_prefs JSONB,
  timezone TEXT,
  reminder_date DATE,
  partner_count INT
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT h.id, h.title, h.emoji, h.user_id,
         p.notification_prefs, p.timezone, owner_day.today,
         (SELECT count(*)::int FROM habit_shares hs
          WHERE hs.habit_id = h.id AND hs.status = 'accepted')
  FROM habits h
  JOIN profiles p ON p.id = h.user_id
  CROSS JOIN LATERAL (
    SELECT coalesce(p.timezone, 'UTC') AS tz,
           (check_ts AT TIME ZONE coalesce(p.timezone, 'UTC'))::date AS today
  ) owner_day
  CROSS JOIN LATERAL (
    SELECT EXTRACT(DOW FROM owner_day.today)::int AS dow
  ) day_of
  CROSS JOIN LATERAL (
    SELECT habit_time(w->>'start') AS starts, habit_time(w->>'end') AS ends
    FROM (SELECT habit_window_on(h.time_window, day_of.dow) AS w) x
  ) day_window
  CROSS JOIN LATERAL (
    SELECT (owner_day.today + day_window.ends) AT TIME ZONE owner_day.tz AS closed_at
  ) closing
  WHERE h.is_paused = false
    AND (h.schedule->'days') @> to_jsonb(day_of.dow)
    AND day_window.ends > day_window.starts
    AND closing.closed_at <= check_ts
    -- A window put in place after it closed is not one they let go by.
    AND closing.closed_at > coalesce(h.timing_changed_at, h.created_at, '-infinity')
    AND (h.frequency <> 'weekly' OR day_of.dow = 6)
    -- Nothing logged today (this week, for a weekly habit), rain checks included
    AND NOT EXISTS (
      SELECT 1 FROM completions c
      WHERE c.habit_id = h.id
        AND c.completed_date <= owner_day.today
        AND c.completed_date >= CASE WHEN h.frequency = 'weekly'
                                     THEN owner_day.today - day_of.dow
                                     ELSE owner_day.today END
    )
    AND (h.last_end_reminder_date IS NULL OR h.last_end_reminder_date < owner_day.today)
    AND EXISTS (SELECT 1 FROM push_subscriptions ps WHERE ps.user_id = p.id)
    AND (p.notification_prefs->>'enabled') IS DISTINCT FROM 'false'
    AND (p.notification_prefs->>'habit_reminders') IS DISTINCT FROM 'false';
$$;

-- Only the habit-reminders edge function calls this.
REVOKE ALL ON FUNCTION public.get_habits_due_for_end_reminder(TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_habits_due_for_end_reminder(TIMESTAMPTZ) TO service_role;
