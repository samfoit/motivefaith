-- =============================================================================
-- A habit's owner is reminded once its time is up (migration 061)
-- =============================================================================
--   psql "postgresql://postgres:postgres@localhost:54322/postgres" -f tests/reminders-after-end.test.sql
--
-- Thursday 8 October 2026, in New York (UTC-4). Everything is rolled back.
-- =============================================================================

\set ON_ERROR_STOP on

BEGIN;

-- The titles reminded at a moment, with the day and the partners counted.
CREATE FUNCTION public._ended(p_at TIMESTAMPTZ) RETURNS TEXT[]
LANGUAGE sql AS $fn$
  SELECT coalesce(array_agg(r.title || ' ' || r.reminder_date || ' ' || r.partner_count ORDER BY r.title), '{}')
  FROM public.get_habits_due_for_end_reminder(p_at) r
  WHERE r.user_id = 'ca000000-0000-4000-8000-000000000001'
$fn$;

INSERT INTO auth.users (id, instance_id, aud, role, email, encrypted_password, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
VALUES
  ('ca000000-0000-4000-8000-000000000001', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'rae-owner@test.com', crypt('pw', gen_salt('bf')), now(), '{"provider":"email","providers":["email"]}'::jsonb, '{"username":"rae_owner"}'::jsonb, now(), now()),
  ('ca000000-0000-4000-8000-000000000002', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'rae-pat@test.com',   crypt('pw', gen_salt('bf')), now(), '{"provider":"email","providers":["email"]}'::jsonb, '{"username":"rae_pat"}'::jsonb,   now(), now());

UPDATE public.profiles SET timezone = 'America/New_York', notification_prefs = '{}'::jsonb
WHERE id = 'ca000000-0000-4000-8000-000000000001';

INSERT INTO public.push_subscriptions (endpoint, user_id, p256dh, auth)
VALUES ('https://push.test/rae-end', 'ca000000-0000-4000-8000-000000000001', 'x', 'y');

-- Run     ends at 11:00 every day, with a partner
-- Friday  ends at 11:00, Fridays only
-- Any     has no set time
INSERT INTO public.habits (id, user_id, title, frequency, schedule, time_window, created_at) VALUES
  ('cb000000-0000-4000-8000-000000000001', 'ca000000-0000-4000-8000-000000000001', 'Run', 'daily',
   '{"days":[0,1,2,3,4,5,6]}', '{"start":"10:00","end":"11:00"}', '2026-10-01 00:00+00'),
  ('cb000000-0000-4000-8000-000000000002', 'ca000000-0000-4000-8000-000000000001', 'Friday', 'specific_days',
   '{"days":[5]}', '{"start":"10:00","end":"11:00"}', '2026-10-01 00:00+00'),
  ('cb000000-0000-4000-8000-000000000003', 'ca000000-0000-4000-8000-000000000001', 'Any', 'daily',
   '{"days":[0,1,2,3,4,5,6]}', NULL, '2026-10-01 00:00+00');

INSERT INTO public.habit_shares (habit_id, shared_with, status, initiated_by, responded_at)
VALUES ('cb000000-0000-4000-8000-000000000001', 'ca000000-0000-4000-8000-000000000002',
        'accepted', 'ca000000-0000-4000-8000-000000000001', '2026-10-02 00:00+00');

DO $$
BEGIN
  ASSERT public._ended('2026-10-08 14:45:02+00') = '{}', 'TEST 1a FAILED: reminded before the end';
  ASSERT public._ended('2026-10-08 15:00:02+00') = ARRAY['Run 2026-10-08 1'],
    format('TEST 1b FAILED: 11:00 reminded %s', public._ended('2026-10-08 15:00:02+00'));
  ASSERT public._ended('2026-10-09 03:45:02+00') = ARRAY['Run 2026-10-08 1'],
    'TEST 1c FAILED: one not delivered yet should still go out at 23:45';
  ASSERT public._ended('2026-10-09 04:00:02+00') = '{}', 'TEST 1d FAILED: reminded after midnight';
  RAISE NOTICE 'TEST 1 PASSED: reminded from the end until midnight, on its days, never with no time';
END $$;

UPDATE public.habits SET last_end_reminder_date = '2026-10-08' WHERE id = 'cb000000-0000-4000-8000-000000000001';
DO $$
BEGIN
  ASSERT public._ended('2026-10-08 15:15:02+00') = '{}', 'TEST 2a FAILED: reminded twice in a day';
  ASSERT public._ended('2026-10-10 15:15:02+00') = ARRAY['Run 2026-10-10 1'], 'TEST 2b FAILED: not reminded another day';
  RAISE NOTICE 'TEST 2 PASSED: once a day';
END $$;

INSERT INTO public.completions (habit_id, user_id, completion_type, completed_date, completed_at)
VALUES ('cb000000-0000-4000-8000-000000000001', 'ca000000-0000-4000-8000-000000000001',
        'quick', '2026-10-10', '2026-10-10 13:30+00');
DO $$
BEGIN
  ASSERT public._ended('2026-10-10 15:15:02+00') = '{}', 'TEST 3 FAILED: reminded about a habit already done';
  RAISE NOTICE 'TEST 3 PASSED: done, not reminded';
END $$;

UPDATE public.habits SET time_window = '{"start":"10:00","end":"12:00"}' WHERE id = 'cb000000-0000-4000-8000-000000000001';
DO $$
BEGIN
  ASSERT (SELECT last_end_reminder_date IS NULL FROM public.habits WHERE id = 'cb000000-0000-4000-8000-000000000001'),
    'TEST 4a FAILED: a new time did not re-arm the reminder';
  UPDATE public.habits SET timing_changed_at = '2026-10-08 17:00+00' WHERE id = 'cb000000-0000-4000-8000-000000000001';
  ASSERT public._ended('2026-10-08 18:00:02+00') = '{}', 'TEST 4b FAILED: reminded about a window set after it closed';
  RAISE NOTICE 'TEST 4 PASSED: a new time re-arms it, one already past does not remind';
END $$;

UPDATE public.habits SET timing_changed_at = NULL WHERE id = 'cb000000-0000-4000-8000-000000000001';
UPDATE public.profiles SET notification_prefs = '{"habit_reminders":false}' WHERE id = 'ca000000-0000-4000-8000-000000000001';
DO $$
BEGIN
  ASSERT public._ended('2026-10-08 18:00:02+00') = '{}', 'TEST 5 FAILED: reminded with reminders off';
  ASSERT NOT has_function_privilege('authenticated', 'public.get_habits_due_for_end_reminder(timestamptz)', 'EXECUTE'),
    'TEST 5 FAILED: any signed-in user can list everyone''s habits';
  RAISE NOTICE 'TEST 5 PASSED: the setting is honored, and only the server can ask';
END $$;

ROLLBACK;
