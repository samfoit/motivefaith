"use client";

import {
  useState,
  useMemo,
  useCallback,
  useEffect,
  useRef,
  useTransition,
} from "react";
import dynamic from "next/dynamic";
import { useIsClient } from "@/lib/hooks/useIsClient";
import { getDayOfWeek, toDateKey, todayDateKey, weekdayName } from "@/lib/utils/timezone";
import {
  isHabitScheduledOn,
  makeupOriginOn,
  parseTimeWindow,
  sortByStart,
  windowOn,
  type DayWindow,
} from "@/lib/utils/schedule";
import { useRouter } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import type { HabitWithCompletions } from "@/components/habits/HabitCard";
import type { MoveLabels } from "@/lib/types/habit";
import type { CheckInAction } from "@/lib/constants/check-in";
import {
  isHabitPausedError,
  isRainCheck,
  type CompletionType,
} from "@/lib/constants/completion";
import type { RainCheckReason } from "@/lib/constants/rain-check";
import { useCompleteHabit, PrivateOfflineError } from "@/lib/hooks/useCompleteHabit";
import {
  useConfirmSharing,
  usePrefetchSharing,
  useSharingLooksClear,
} from "@/lib/hooks/useConfirmSharing";
import { useHabitDrawerStore } from "@/lib/stores/habit-drawer-store";
import { useToast } from "@/components/ui/Toast";
import { Skeleton, SkeletonScreen } from "@/components/ui/Skeleton";
import { DashboardContentSkeleton } from "./DashboardSkeleton";
import { ViewMenu } from "./ViewMenu";
import { TopBarActions, TopBarTitle } from "@/components/layout/TopBarSlots";
import { TOP_BAR_TITLE_CLASS, TOP_BAR_TITLE_STYLE } from "@/components/layout/topBarStyles";
import { OfflinePanel } from "@/components/pwa/OfflinePanel";
import {
  persistDashboardView,
  readDashboardView,
  type DashboardView,
} from "@/lib/constants/dashboard-view";
import { useDashboard, dashboardKey } from "@/lib/hooks/useDashboard";
import { useAuthUserId } from "@/lib/hooks/useAuthUserId";
import type { DashboardData } from "@/lib/data/dashboard";
import {
  applyCompletion,
  removeCompletion,
  removeHabit,
} from "@/lib/data/dashboard-mutations";
import { countsTowardStreak } from "@/lib/utils/streak";
import { keptBy } from "@/lib/day-kept";
import { useDayKeptStore } from "@/lib/stores/day-kept-store";
import { getBrowserTimezone, DEFAULT_TIMEZONE } from "@/lib/utils/timezone";

/**
 * Last-resort fallback for the lazily-imported views.
 *
 * It should almost never be seen:
 *   - the view the user arrives on is server-rendered (see the view cookie),
 *     so this is not part of a normal page load;
 *   - a user-initiated switch runs inside a transition, so React keeps the
 *     current view on screen while the new chunk loads rather than falling
 *     back at all.
 *
 * That leaves one window: hydration, if the active view's chunk has not
 * arrived by the time React hydrates. Measured at ~257ms on Slow 4G + 4x CPU,
 * which is why this screen uses a 500ms reveal delay rather than the default
 * 200ms — below that it would appear for a few dozen milliseconds and read as
 * a glitch. It replaces a bare `w-full h-64` gray rectangle that shared no
 * visual language with any other skeleton in the app.
 */
function ViewSwitchSkeleton() {
  return (
    <SkeletonScreen
      label="Loading view"
      className="space-y-6 [--skeleton-delay:500ms]"
    >
      <div className="space-y-2">
        <div className="flex justify-between">
          <Skeleton variant="text" width={120} height={16} />
          <Skeleton variant="text" width={32} height={16} />
        </div>
        <Skeleton variant="rect" width="100%" height={8} className="rounded-full" />
      </div>
      <div className="space-y-3">
        {[1, 2, 3].map((i) => (
          <div
            key={i}
            className="flex items-center gap-3 rounded-lg bg-[var(--color-bg-elevated)] p-4 shadow-sm border border-[var(--color-bg-secondary)]"
          >
            <div className="flex-1 min-w-0 space-y-2">
              <div className="flex items-center gap-2">
                <Skeleton variant="circle" width={28} height={28} />
                <Skeleton variant="text" width="60%" height={20} />
              </div>
              <Skeleton variant="text" width="40%" height={14} />
            </div>
            <Skeleton variant="circle" width={40} height={40} />
          </div>
        ))}
      </div>
    </SkeletonScreen>
  );
}

const DayView = dynamic(() => import("./DayView").then((m) => m.DayView), {
  loading: ViewSwitchSkeleton,
});
const WeekView = dynamic(() => import("./WeekView").then((m) => m.WeekView), {
  loading: ViewSwitchSkeleton,
});
const MonthView = dynamic(() => import("./MonthView").then((m) => m.MonthView), {
  loading: ViewSwitchSkeleton,
});

const CompletionForm = dynamic(
  () =>
    import("@/components/habits/CompletionForm").then((m) => m.CompletionForm),
  { ssr: false, loading: () => null },
);
const StreakCelebration = dynamic(
  () =>
    import("@/components/habits/StreakCelebration").then(
      (m) => m.StreakCelebration,
    ),
  { ssr: false, loading: () => null },
);
const ShareCardSheet = dynamic(
  () => import("@/components/social/ShareCardSheet").then((m) => m.ShareCardSheet),
  { ssr: false },
);
const CompletionFlyout = dynamic(
  () =>
    import("@/components/habits/CompletionFlyout").then(
      (m) => m.CompletionFlyout,
    ),
  { ssr: false, loading: () => null },
);

// ---------------------------------------------------------------------------
// Streak milestones
// ---------------------------------------------------------------------------

function getGreeting(timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    hour: "numeric",
    hour12: false,
    timeZone,
  }).formatToParts(new Date());
  const parsed = parseInt(parts.find((p) => p.type === "hour")?.value ?? "12", 10);
  const hour = Number.isNaN(parsed) ? 12 : parsed;
  if (hour < 12) return "Good morning";
  if (hour < 17) return "Good afternoon";
  return "Good evening";
}

const STREAK_MILESTONES = [7, 14, 21, 30, 50, 100] as const;

const MILESTONE_MESSAGES: Record<number, string> = {
  7: "One week faithful!",
  14: "Two weeks steadfast!",
  21: "21 days — discipline formed!",
  30: "A full month of faithfulness!",
  50: "50-day streak — perseverance!",
  100: "100 days — well done, good and faithful servant!",
};

/**
 * How long a quick check-in stays undoable.
 *
 * The write is held back for this window rather than written and later
 * deleted: reversing a completion server-side would also have to unwind the
 * streak the insert trigger just advanced, and there is no honest way to know
 * what `streak_best` was before it. Nothing is sent until the window closes,
 * so "undo" is simply "never sent" — and the toast that offers it is on screen
 * for exactly as long as the window lasts.
 */
const UNDO_WINDOW_MS = 6000;

type PendingCompletion = {
  timer: ReturnType<typeof setTimeout>;
  toastId: string;
  /** Sends the check-in now, ending its undo window early. */
  commit: () => Promise<void>;
};

interface DashboardClientProps {
  /**
   * Rendered in the TopBar beside the view menu. Passed down from the page so the link stays
   * in the Server Component — it is the same markup for every user, which is
   * the point of the shell.
   */
  headerAction?: React.ReactNode;
}

type TimeGroup = "morning" | "afternoon" | "evening" | "anytime";

/** Where today's window puts a habit: no window today is Anytime. */
function getTimeGroup(
  timeWindow: { start?: string; end?: string } | null,
): TimeGroup {
  if (!timeWindow?.start) return "anytime";
  const hour = parseInt(timeWindow.start.split(":")[0], 10);
  if (isNaN(hour)) return "anytime";
  if (hour < 12) return "morning";
  if (hour < 17) return "afternoon";
  return "evening";
}

/**
 * Real check-ins logged today. A habit can be done more than once a day; the
 * first one completes it, and a rain check is not one at all.
 */
function checkInsToday(
  completions: { completed_at: string; completion_type?: string | null }[],
  tz: string,
): number {
  const today = todayDateKey(tz);
  return completions.filter(
    (c) =>
      !isRainCheck(c.completion_type) && toDateKey(c.completed_at, tz) === today,
  ).length;
}

/**
 * A rain check settles the day without closing the habit: it is shown
 * differently, and the user can still change their mind and check in.
 */
function isRainCheckedToday(
  completions: { completed_at: string; completion_type?: string | null }[],
  tz: string,
): boolean {
  const today = todayDateKey(tz);
  return completions.some(
    (c) =>
      isRainCheck(c.completion_type) && toDateKey(c.completed_at, tz) === today,
  );
}


/**
 * The day today's rain check promised to make the habit up on, as a weekday
 * name — or null when today's rain check was a plain skip, or there isn't one.
 */
function rainCheckMovedToToday(
  completions: {
    completed_at: string;
    completion_type?: string | null;
    rain_check_moved_to?: string | null;
  }[],
  tz: string,
): string | null {
  const today = todayDateKey(tz);
  for (const c of completions) {
    if (!isRainCheck(c.completion_type)) continue;
    if (toDateKey(c.completed_at, tz) !== today) continue;
    if (c.rain_check_moved_to) return weekdayName(c.rain_check_moved_to);
  }
  return null;
}

export function DashboardClient({ headerAction }: DashboardClientProps) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const userId = useAuthUserId();
  // Check-ins shown optimistically that the server does not have yet — held
  // in their undo window, or in flight. While any exist, refetches are held
  // off: one landing in that gap would briefly undo the check-in on screen.
  const [unconfirmedWrites, setUnconfirmedWrites] = useState(0);
  const beginWrite = useCallback(() => setUnconfirmedWrites((n) => n + 1), []);
  const endWrite = useCallback(() => setUnconfirmedWrites((n) => n - 1), []);
  const { data, isPending, isError, refetch } = useDashboard({
    holdRefetch: unconfirmedWrites > 0,
  });
  const queryKey = dashboardKey(userId);

  const firstName = data?.firstName ?? null;
  const isClient = useIsClient();
  /** Render the real views only once there is something real to render. */
  const showData = !isPending && !(isError && !data);

  /**
   * Roll the cache back to a captured snapshot after a failed write, then
   * catch up with the server: the check-in cancelled any refetch that was in
   * flight (one a change on another device had started, say), and the
   * snapshot predates whatever it would have brought.
   */
  const restore = useCallback(
    (snapshot: DashboardData | undefined) => {
      if (snapshot) queryClient.setQueryData(queryKey, snapshot);
      void queryClient.invalidateQueries({ queryKey });
    },
    [queryClient, queryKey],
  );

  /**
   * Refetch after a write, unless it was queued offline: the optimistic entry
   * is then the only record the UI has until the outbox drains, and a refetch
   * would either fail or overwrite it with server data that does not have it
   * yet.
   */
  const settleWrite = useCallback(
    (result: unknown) => {
      if (result && typeof result === "object" && "queued" in result) return;
      if (navigator.onLine) void queryClient.invalidateQueries({ queryKey });
    },
    [queryClient, queryKey],
  );

  // The payload carries the user's stored timezone; before it arrives, fall
  // back to the browser's, so dates are right from the first paint.
  const timezone = data?.timezone || getBrowserTimezone() || DEFAULT_TIMEZONE;

  // The cache is the single source of truth, including for optimistic
  // updates. Keeping optimism in component state instead — as this did — meant
  // a completion logged offline disappeared from the UI on reload while still
  // sitting unsent in the outbox, because only the cache is persisted.
  //
  // Every view lists habits by when they start today.
  const habits = useMemo(
    () => sortByStart(data?.habits ?? [], getDayOfWeek(new Date(), timezone)),
    [data, timezone],
  );

  const completeHabit = useCompleteHabit();
  const confirmSharing = useConfirmSharing();
  const sharingLooksClear = useSharingLooksClear();
  const prefetchSharing = usePrefetchSharing();
  const { show: showToast, remove: removeToast, ToastElements } = useToast();

  /**
   * A check-in refused because its habit was paused after this list was
   * fetched — from another device, often. Paused habits aren't shown here.
   */
  const dropPausedHabit = useCallback(
    (habitId: string, title: string | undefined) => {
      queryClient.setQueryData<DashboardData>(queryKey, (old) =>
        removeHabit(old, habitId),
      );
      showToast({
        variant: "error",
        title: `${title ?? "This habit"} is paused`,
        description: "Resume it from its page to check in.",
      });
    },
    [queryClient, queryKey, showToast],
  );
  const [showConfetti, setShowConfetti] = useState(false);
  const [flyout, setFlyout] = useState<{ emoji: string; from: { x: number; y: number } } | null>(null);
  const [completionHabitId, setCompletionHabitId] = useState<string | null>(
    null,
  );
  // Which check-in the habit card's drawer asked for, so the sheet can open
  // straight onto the camera, recorder or note instead of the picker.
  const [completionAction, setCompletionAction] =
    useState<Exclude<CheckInAction, "quick"> | null>(null);
  // Read synchronously in the initializer, so the user's actual view is
  // chosen in the very first client render. Restoring it in an effect instead
  // is what produced DIAGNOSIS R5: a second render mounted a lazily-imported
  // view whose chunk had not downloaded, flashing a gray placeholder ~2s after
  // the page looked finished.
  const [viewMode, setViewMode] = useState<DashboardView>(readDashboardView);

  // Switching views loads a different chunk. Inside a transition React keeps
  // the view that is currently on screen until the new one is ready, instead
  // of tearing it down and showing a placeholder — so a switch never flashes
  // a loading state, however slow the chunk is.
  const [, startViewTransition] = useTransition();

  const handleViewModeChange = useCallback(
    (mode: DashboardView) => {
      persistDashboardView(mode);
      startViewTransition(() => setViewMode(mode));
    },
    [],
  );
  // What the share sheet should draw, or null when it is closed. The habit is
  // captured at the moment the milestone fires rather than looked up on open,
  // so a later check-in cannot change the card under the user.
  const [shareCard, setShareCard] = useState<
    { title: string; streak: number; unit: string } | null
  >(null);

  const dismissConfetti = useCallback(() => setShowConfetti(false), []);
  const dismissFlyout = useCallback(() => setFlyout(null), []);

  const checkMilestone = useCallback(
    (habitTitle: string, newStreak: number, frequency?: string | null) => {
      if (!(STREAK_MILESTONES as readonly number[]).includes(newStreak)) return;
      const unit = frequency === "weekly" ? "week" : "day";
      setShowConfetti(true);
      showToast({
        variant: "success",
        title: `${MILESTONE_MESSAGES[newStreak]} 🔥`,
        description: `${habitTitle} — ${newStreak}-${unit} streak`,
        duration: 8000,
        action: {
          label: "Share",
          altText: `Share your ${newStreak}-${unit} streak`,
          onClick: () => setShareCard({ title: habitTitle, streak: newStreak, unit }),
        },
      });
    },
    [showToast],
  );

  const completionHabit = completionHabitId
    ? habits.find((h) => h.id === completionHabitId)
    : null;

  const checkInCountMap = useMemo(() => {
    const map = new Map<string, number>();
    habits.forEach((h) => map.set(h.id, checkInsToday(h.completions, timezone)));
    return map;
  }, [habits, timezone]);

  const completionMap = useMemo(() => {
    const map = new Map<string, boolean>();
    checkInCountMap.forEach((count, id) => map.set(id, count > 0));
    return map;
  }, [checkInCountMap]);

  const rainCheckMap = useMemo(() => {
    const map = new Map<string, boolean>();
    habits.forEach((h) =>
      map.set(h.id, isRainCheckedToday(h.completions, timezone)),
    );
    return map;
  }, [habits, timezone]);

  /**
   * Habits sitting on today only because an earlier rain check was moved onto
   * it, keyed to the weekday they moved from. This is the one way a habit
   * appears off its own schedule.
   */
  const makeupMap = useMemo(() => {
    const today = todayDateKey(timezone);
    const map = new Map<string, string>();
    habits.forEach((h) => {
      const from = makeupOriginOn(h.completions, today, timezone);
      if (from) map.set(h.id, weekdayName(from));
    });
    return map;
  }, [habits, timezone]);

  const moveMap = useMemo(() => {
    const map = new Map<string, MoveLabels>();
    habits.forEach((h) => {
      const movedTo = rainCheckMovedToToday(h.completions, timezone);
      const movedFrom = makeupMap.get(h.id) ?? null;
      if (movedTo || movedFrom) map.set(h.id, { movedTo, movedFrom });
    });
    return map;
  }, [habits, timezone, makeupMap]);

  const todayHabits = useMemo(
    () =>
      habits.filter(
        (h) =>
          isHabitScheduledOn(h, new Date(), timezone) || makeupMap.has(h.id),
      ),
    [habits, timezone, makeupMap],
  );

  /**
   * Each habit's window today. A habit can keep a different time on some
   * days, or none at all — 8 on weekdays, 4 at the weekend — so its section
   * and the time on its card are today's.
   */
  const todayWindowMap = useMemo(() => {
    const weekday = getDayOfWeek(new Date(), timezone);
    const map = new Map<string, DayWindow | null>();
    todayHabits.forEach((h) =>
      map.set(h.id, windowOn(parseTimeWindow(h.time_window), weekday)),
    );
    return map;
  }, [todayHabits, timezone]);

  const groupedHabits = useMemo(() => {
    const groups: Record<TimeGroup, HabitWithCompletions[]> = {
      morning: [],
      afternoon: [],
      evening: [],
      anytime: [],
    };
    todayHabits.forEach((habit) => {
      groups[getTimeGroup(todayWindowMap.get(habit.id) ?? null)].push(habit);
    });
    return groups;
  }, [todayHabits, todayWindowMap]);

  const topStreaks = useMemo(
    () =>
      [...habits]
        .filter((h) => (h.streak_current ?? 0) > 0)
        .sort((a, b) => (b.streak_current ?? 0) - (a.streak_current ?? 0))
        .slice(0, 3),
    [habits],
  );

  const completedCount = useMemo(
    () => todayHabits.filter((h) => completionMap.get(h.id)).length,
    [todayHabits, completionMap],
  );


  const handleCompletion = async ({
    type,
    evidenceUrl,
    notes,
    rainCheckReason,
    rainCheckMovedTo,
    isPrivate,
  }: {
    type: CompletionType;
    evidenceUrl?: string;
    notes?: string;
    rainCheckReason?: RainCheckReason;
    rainCheckMovedTo?: string;
    isPrivate?: boolean;
  }) => {
    if (!completionHabitId) return;
    const habitId = completionHabitId;
    const habit = habits.find((h) => h.id === habitId);
    const prevStreak = habit?.streak_current ?? 0;
    // Only the day's first real check-in advances the streak, so only it can
    // cross a milestone. A rain check holds the streak where it is, and doing
    // the habit again today leaves it where the first time put it.
    const counts =
      !!habit &&
      !isRainCheck(type) &&
      countsTowardStreak(habit, habit.completions, timezone);

    // Optimistic update, written to the cache so it is persisted and survives
    // a reload while the write is still queued offline. A fetch already in
    // flight is cancelled first, or its server copy would land on top of it.
    beginWrite();
    void queryClient.cancelQueries({ queryKey });
    const snapshot = queryClient.getQueryData<DashboardData>(queryKey);
    const updated = queryClient.setQueryData<DashboardData>(queryKey, (old) =>
      applyCompletion(old, {
        habitId,
        tempId: `temp-${Date.now()}`,
        type,
        rainCheckMovedTo,
      }),
    );
    // The day's last habit: light the lamp now, as the check shows, rather
    // than after the round trip.
    const kept = keptBy(snapshot, updated);
    if (kept) useDayKeptStore.getState().offer(kept);

    try {
      const result = await completeHabit.mutateAsync({
        habitId,
        type,
        evidenceUrl,
        notes,
        rainCheckReason,
        rainCheckMovedTo,
        isPrivate,
      });
      if (counts) {
        checkMilestone(habit.title, prevStreak + 1, habit.frequency);
      }
      settleWrite(result);
    } catch (err) {
      restore(snapshot);
      if (kept) useDayKeptStore.getState().dismiss();
      if (err instanceof PrivateOfflineError) {
        showToast({
          variant: "error",
          title: "You're offline",
          description: "Private check-ins need a connection.",
        });
      } else if (isHabitPausedError(err)) {
        dropPausedHabit(habitId, habit?.title);
      }
    } finally {
      endWrite();
    }
  };

  // Quick check-ins waiting out their undo window, keyed by habit. Each entry
  // carries its own commit closure, captured when the check-in was made, so
  // the timer and the page-hide flush can send it without re-subscribing every
  // time `habits` changes.
  const pendingRef = useRef(new Map<string, PendingCompletion>());

  const settle = useCallback((habitId: string): PendingCompletion | null => {
    const pending = pendingRef.current.get(habitId);
    if (!pending) return null;
    clearTimeout(pending.timer);
    pendingRef.current.delete(habitId);
    return pending;
  }, []);

  /**
   * Log a quick check-in in place, held for its undo window. Nothing is sent
   * until `allowed`, the sharing answer, says yes: a check-in shown before
   * that answer was in (see `startQuickCheckIn`) is taken back on a "Not now",
   * with nothing ever having gone out.
   */
  const quickComplete = useCallback(
    (
      habitId: string,
      origin: { x: number; y: number } | undefined,
      allowed: Promise<boolean>,
    ) => {
      // One held at a time per habit. Two taps landing before the sharing
      // check answers both act on the render they were made in, and a second
      // quick check-in inside the undo window is far likelier a double tap
      // than the habit done twice in six seconds.
      if (pendingRef.current.has(habitId)) return;
      const habit = habits.find((h) => h.id === habitId);
      const prevStreak = habit?.streak_current ?? 0;
      // Done already today: logged all the same, but the streak has the day.
      const counts =
        !!habit && countsTowardStreak(habit, habit.completions, timezone);
      const tempId = `temp-${Date.now()}`;

      // Fly the emoji to the feed icon to show it's being shared
      if (origin) {
        setFlyout({ emoji: habit?.emoji ?? "✓", from: origin });
      }

      // Optimistic update, in the cache rather than component state — see the
      // note on `habits` above. Cancel any fetch in flight first, as above.
      beginWrite();
      void queryClient.cancelQueries({ queryKey });
      const snapshot = queryClient.getQueryData<DashboardData>(queryKey);
      const updated = queryClient.setQueryData<DashboardData>(queryKey, (old) =>
        applyCompletion(old, { habitId, tempId, type: "quick" }),
      );
      // Lit with the check, not when the undo window closes six seconds on.
      // The toast sits above the moment, so Undo is still in reach, and an
      // undo puts the lamp out again.
      const kept = keptBy(snapshot, updated);
      if (kept) useDayKeptStore.getState().offer(kept);

      /** Off the screen again, with nothing sent. */
      const takeBack = () => {
        if (kept) useDayKeptStore.getState().dismiss();
        queryClient.setQueryData<DashboardData>(queryKey, (old) =>
          removeCompletion(old, { habitId, tempId, streak: prevStreak }),
        );
        // Checking in cancelled any refetch in flight; catch up on it.
        void queryClient.invalidateQueries({ queryKey });
        endWrite();
      };

      const undo = () => {
        const pending = settle(habitId);
        if (!pending) return; // Window already closed: commit has it now.
        removeToast(pending.toastId);
        takeBack();
      };

      const commit = async () => {
        const pending = settle(habitId);
        if (!pending) return;
        // Take the toast down with the window, so an "Undo" that would no
        // longer undo anything is never left on screen.
        removeToast(pending.toastId);
        // Answered long before now, as a rule. If the question is still up
        // as the window closes, the write waits for the answer.
        if (!(await allowed)) {
          takeBack();
          return;
        }
        try {
          const result = await completeHabit.mutateAsync({ habitId, type: "quick" });
          if (counts) {
            checkMilestone(habit.title, prevStreak + 1, habit.frequency);
          }
          settleWrite(result);
        } catch (err) {
          restore(snapshot);
          if (kept) useDayKeptStore.getState().dismiss();
          if (isHabitPausedError(err)) {
            dropPausedHabit(habitId, habit?.title);
          } else {
            showToast({
              variant: "error",
              title: "Check-in failed",
              description: habit?.title,
            });
          }
        } finally {
          endWrite();
        }
      };

      const toastId = showToast({
        variant: "success",
        title: `${habit?.emoji ?? "✓"} ${counts ? "Checked in" : "Checked in again"}`,
        description: habit?.title,
        duration: UNDO_WINDOW_MS,
        action: {
          label: "Undo",
          altText: `Undo the check-in for ${habit?.title ?? "this habit"}`,
          onClick: undo,
        },
      });

      pendingRef.current.set(habitId, {
        toastId,
        commit,
        timer: setTimeout(commit, UNDO_WINDOW_MS),
      });

      // "Not now" inside the window takes it back then and there.
      void allowed.then((yes) => {
        if (!yes) undo();
      });
    },
    [
      habits,
      timezone,
      completeHabit,
      checkMilestone,
      queryClient,
      queryKey,
      restore,
      settleWrite,
      showToast,
      removeToast,
      settle,
      beginWrite,
      endWrite,
      dropPausedHabit,
    ],
  );

  /**
   * A quick check-in, from the circle or the drawer.
   *
   * The first check-in that would reach a partner or a group waits for the
   * user to say that's fine. When the last look found nobody it would reach,
   * it shows at once and only its write, held for the undo window anyway,
   * waits on a fresh look. That look used to come first, so for anyone whose
   * check-ins reach nobody, a tap more than 30 seconds after the last look
   * did nothing until the round trip landed: most taps on the Month view,
   * which gets browsed before anything is checked in.
   *
   * When someone may see it, the question still comes before it shows.
   */
  const startQuickCheckIn = useCallback(
    async (habitId: string, origin?: { x: number; y: number }) => {
      const showNow = sharingLooksClear([habitId]);
      // Anything but a yes sends nothing.
      const allowed = confirmSharing([habitId]).catch(() => false);
      if (!showNow && !(await allowed)) return;
      quickComplete(habitId, origin, allowed);
    },
    [sharingLooksClear, confirmSharing, quickComplete],
  );

  // The circle: the day's first check-in. Doing the habit again goes through
  // the drawer, so a stray tap on a done habit logs nothing.
  const handleQuickComplete = useCallback(
    async (habitId: string, origin?: { x: number; y: number }) => {
      if (completionMap.get(habitId)) return;
      await startQuickCheckIn(habitId, origin);
    },
    [completionMap, startQuickCheckIn],
  );

  useEffect(() => {
    const pending = pendingRef.current;
    const flush = () => {
      for (const entry of [...pending.values()]) void entry.commit();
    };
    // Leaving the page — or backgrounding it on mobile — ends the undo window:
    // send what is held rather than dropping it.
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") flush();
    };
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      flush();
    };
  }, []);

  const handleHabitPress = useCallback(
    (habitId: string) => {
      router.push(`/main/habits/${habitId}`);
    },
    [router],
  );

  /**
   * Can today still be rain-checked? Not once the habit is done, and not a
   * second time — no point stacking another skip on one. Nor on a makeup:
   * the habit is only on today because an earlier skip promised it, and
   * moving a promise again would let it be deferred forever. The habit's own
   * scheduled days still offer it.
   */
  const canRainCheck = useCallback(
    (habitId: string) => {
      if (completionMap.get(habitId) || rainCheckMap.get(habitId)) return false;
      const habit = habits.find((h) => h.id === habitId);
      return !habit || isHabitScheduledOn(habit, new Date(), timezone);
    },
    [completionMap, rainCheckMap, habits, timezone],
  );

  // A habit done today still takes check-ins here — doing it again is one
  // too, it just doesn't add to the streak.
  const handleCheckIn = useCallback(
    async (
      habitId: string,
      action: CheckInAction,
      origin?: { x: number; y: number },
    ) => {
      if (action === "rain_check" && !canRainCheck(habitId)) return;
      // A quick check-in needs nothing else from the user — log it in place.
      if (action === "quick") {
        await startQuickCheckIn(habitId, origin);
        return;
      }
      // Asked before the camera, recorder or note opens rather than when it
      // is sent, so saying "not now" never throws away a take or a note.
      if (!(await confirmSharing([habitId]))) return;
      setCompletionAction(action);
      setCompletionHabitId(habitId);
    },
    [canRainCheck, confirmSharing, startQuickCheckIn],
  );

  // The drawer's photo, voice and note sheets do wait on the sharing answer,
  // so bring it up to date as the drawer opens: by the time one is picked it
  // is fresh, and nothing waits.
  useEffect(
    () =>
      useHabitDrawerStore.subscribe((state, prev) => {
        if (state.openHabitId && state.openHabitId !== prev.openHabitId) {
          prefetchSharing();
        }
      }),
    [prefetchSharing],
  );

  const handleCreateHabit = useCallback(() => {
    router.push("/main/habits/new");
  }, [router]);

  return (
    <>
      {/*
        Greeting — rendered on the client only, and deliberately so.

        This document is cached by the service worker and replayed to whoever
        opens the app next, including tomorrow and including offline. A
        time-of-day greeting or the user's name baked in at request time would
        be both stale and a data leak. It goes into the TopBar, whose height is
        fixed, so filling it in after hydration shifts nothing (the
        dashboard's CLS is 0.0000 and must stay there), and the h1 is
        single-line so a long display name cannot reflow the bar either.
        No date under it: the phone already shows one, and two lines left the
        56px bar no room to breathe.
      */}
      {isClient && (
        <TopBarTitle>
          <h1 className={TOP_BAR_TITLE_CLASS} style={TOP_BAR_TITLE_STYLE}>
            {getGreeting(timezone)}
            {firstName ? `, ${firstName}` : ""}
          </h1>
        </TopBarTitle>
      )}
      <TopBarActions>
        {showData && habits.length > 0 && (
          <ViewMenu value={viewMode} onChange={handleViewModeChange} />
        )}
        {headerAction}
      </TopBarActions>

      {isPending && <DashboardContentSkeleton />}

      {/*
        No data and no cached copy to fall back on. Without this the views
        below would render their "create your first habit" empty state, which
        tells the user their habits are gone rather than that the app could
        not reach them.
      */}
      {isError && !data && (
        <OfflinePanel what="Your habits" onRetry={() => void refetch()} />
      )}

      {/* Views */}
      {showData && viewMode === "day" && (
        <DayView
          todayHabits={todayHabits}
          groupedHabits={groupedHabits}
          topStreaks={topStreaks}
          completionMap={completionMap}
          checkInCountMap={checkInCountMap}
          rainCheckMap={rainCheckMap}
          moveMap={moveMap}
          todayWindowMap={todayWindowMap}
          completedCount={completedCount}
          hasHabits={habits.length > 0}
          onQuickComplete={handleQuickComplete}
          onHabitPress={handleHabitPress}
          onCheckIn={handleCheckIn}
          onCreateHabit={handleCreateHabit}
        />
      )}

      {showData && viewMode === "week" && habits.length > 0 && (
        <WeekView
          habits={habits}
          timezone={timezone}
          onHabitPress={handleHabitPress}
          onCheckIn={handleCheckIn}
        />
      )}

      {showData && viewMode === "month" && habits.length > 0 && (
        <MonthView
          habits={habits}
          timezone={timezone}
          onHabitPress={handleHabitPress}
          onCheckIn={handleCheckIn}
          onQuickComplete={handleQuickComplete}
        />
      )}

      {/* Completion Sheet */}
      <CompletionForm
        open={!!completionHabit}
        onOpenChange={(open) => {
          if (!open) {
            setCompletionHabitId(null);
            setCompletionAction(null);
          }
        }}
        initialAction={completionAction}
        habitId={completionHabit?.id ?? ""}
        habitTitle={completionHabit?.title ?? ""}
        habitEmoji={completionHabit?.emoji ?? ""}
        habitSchedule={completionHabit?.schedule}
        timezone={timezone}
        defaultPrivate={completionHabit?.private_checkins ?? false}
        allowRainCheck={!!completionHabit && canRainCheck(completionHabit.id)}
        onComplete={handleCompletion}
      />

      {shareCard && (
        <ShareCardSheet
          open
          onOpenChange={(next) => { if (!next) setShareCard(null); }}
          title={shareCard.title}
          streak={shareCard.streak}
          unit={shareCard.unit}
        />
      )}

      {/* Streak milestone celebration */}
      <StreakCelebration active={showConfetti} onDone={dismissConfetti} />
      <CompletionFlyout active={!!flyout} emoji={flyout?.emoji ?? ""} from={flyout?.from} onDone={dismissFlyout} />
      {ToastElements}
    </>
  );
}
