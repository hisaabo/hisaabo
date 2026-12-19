import { describe, expect, it } from "vitest";
import {
  AUTOMATION_PAUSE_AFTER_DAYS,
  DAY_MS,
  INACTIVITY_REMINDER_AFTER_DAYS,
  shouldPauseTenantAutomation,
  shouldSendTenantInactivityReminder,
} from "./tenant-inactivity-policy.js";

describe("tenant inactivity policy", () => {
  const now = new Date("2026-12-11T00:00:00.000Z");

  it("does not pause automation before seven full days", () => {
    expect(shouldPauseTenantAutomation(new Date(now.getTime() - AUTOMATION_PAUSE_AFTER_DAYS * DAY_MS + 1), now)).toBe(false);
  });

  it("pauses automation at seven days", () => {
    expect(shouldPauseTenantAutomation(new Date(now.getTime() - AUTOMATION_PAUSE_AFTER_DAYS * DAY_MS), now)).toBe(true);
  });

  it("sends one reminder at 30 days when no reminder was sent", () => {
    expect(shouldSendTenantInactivityReminder(
      new Date(now.getTime() - INACTIVITY_REMINDER_AFTER_DAYS * DAY_MS),
      null,
      now,
    )).toBe(true);
  });

  it("does not repeat a reminder during the same inactive period", () => {
    expect(shouldSendTenantInactivityReminder(
      new Date(now.getTime() - 31 * DAY_MS),
      new Date(now.getTime() - DAY_MS),
      now,
    )).toBe(false);
  });
});
