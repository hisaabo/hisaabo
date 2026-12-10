export const DAY_MS = 24 * 60 * 60 * 1000;
export const AUTOMATION_PAUSE_AFTER_DAYS = 7;
export const INACTIVITY_REMINDER_AFTER_DAYS = 30;

/** True when an organization has had no human activity for at least seven days. */
export function shouldPauseTenantAutomation(lastActivityAt: Date, now: Date = new Date()): boolean {
  return now.getTime() - lastActivityAt.getTime() >= AUTOMATION_PAUSE_AFTER_DAYS * DAY_MS;
}

/** True once an organization has been idle for 30 days and has not been reminded in this idle period. */
export function shouldSendTenantInactivityReminder(
  lastActivityAt: Date,
  reminderSentAt: Date | null,
  now: Date = new Date(),
): boolean {
  return reminderSentAt === null &&
    now.getTime() - lastActivityAt.getTime() >= INACTIVITY_REMINDER_AFTER_DAYS * DAY_MS;
}
