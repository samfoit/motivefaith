import { describe, expect, it } from "vitest";
import { endPush, startPush } from "../supabase/functions/habit-reminders/reminder-push";

const run = { title: "Run", emoji: "🏃" };

describe("habit reminder pushes", () => {
  it("says it's time as a habit starts", () => {
    expect(startPush(run).title).toBe("🏃 Time for Run");
  });

  it("points to the partners once its time is up", () => {
    expect(endPush(run, 2)).toEqual({
      title: "🏃 Run",
      body: "Be sure to check in with your partners on this today.",
    });
    expect(endPush(run, 1).body).toBe("Be sure to check in with your partner on this today.");
  });

  it("mentions no partners on a habit without any", () => {
    expect(endPush(run, 0).body).toBe("Don't forget to check this off today.");
  });

  it("leaves out an emoji the habit doesn't have", () => {
    expect(startPush({ title: "Run", emoji: null }).title).toBe("Time for Run");
    expect(endPush({ title: "Run", emoji: null }, 0).title).toBe("Run");
  });
});
