/**
 * The words of the pushes that remind someone about their own habit.
 *
 *   🏃 Time for Run                                          as it starts
 *   Tap to log your completion
 *
 *   🏃 Run                                                   its time is up,
 *   Be sure to check in with your partners on this today.    nothing logged
 *
 * After the end the habit's name stands alone as the title: no sentence built
 * around it fits every habit ("Did you get to No sugar?").
 *
 * Kept free of imports so the app's tests can load it as well as Deno.
 */

export interface ReminderHabit {
  title: string;
  /** A habit can have none; it is left out rather than pushed as "null". */
  emoji: string | null;
}

export interface ReminderWords {
  title: string;
  body: string;
}

export function startPush({ title, emoji }: ReminderHabit): ReminderWords {
  return {
    title: emoji ? `${emoji} Time for ${title}` : `Time for ${title}`,
    body: "Tap to log your completion",
  };
}

export function endPush(
  { title, emoji }: ReminderHabit,
  /** Accepted partners on the habit. */
  partnerCount: number,
): ReminderWords {
  let body = "Don't forget to check this off today.";
  if (partnerCount === 1) body = "Be sure to check in with your partner on this today.";
  if (partnerCount > 1) body = "Be sure to check in with your partners on this today.";
  return { title: emoji ? `${emoji} ${title}` : title, body };
}
