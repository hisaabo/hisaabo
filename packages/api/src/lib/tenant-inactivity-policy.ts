/**
 * What happens to an organization nobody signs in to (hosted, multi-tenant mode only).
 *
 *  - After 7 idle days its background automation pauses. When someone returns,
 *    recurring invoices that came due during the pause are skipped, not billed.
 *  - After 30 idle days its owners get a reminder email, repeated weekly, three at
 *    most. Anyone signing in resets this: a later idle period starts from zero.
 *
 * Self-hosted installs are exempt: the load is the operator's own, and silently
 * stopping a shop's billing would be worse than running it.
 */
import { tenants } from "@hisaabo/db";

export const DAY_MS = 24 * 60 * 60 * 1000;
export const AUTOMATION_PAUSE_AFTER_DAYS = 7;
export const INACTIVITY_REMINDER_AFTER_DAYS = 30;
export const INACTIVITY_REMINDER_INTERVAL_DAYS = 7;
export const MAX_INACTIVITY_REMINDERS = 3;

/** A past pause of automation: `from` inclusive, `until` (the return) exclusive. */
export interface PauseWindow {
  from: Date;
  until: Date;
}

/** The `tenants` columns a background job needs to apply the policy. */
export const inactivityPolicyColumns = {
  lastActivityAt: tenants.lastActivityAt,
  automationPausedFrom: tenants.automationPausedFrom,
  automationResumedAt: tenants.automationResumedAt,
};

export function inactivityPolicyEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.MULTI_TENANT === "true";
}

/** True when the policy applies and nobody has used the organization for seven days. */
export function shouldPauseTenantAutomation(lastActivityAt: Date, now: Date = new Date()): boolean {
  return inactivityPolicyEnabled() &&
    now.getTime() - lastActivityAt.getTime() >= AUTOMATION_PAUSE_AFTER_DAYS * DAY_MS;
}

export function pauseWindowOf(t: { automationPausedFrom: Date | null; automationResumedAt: Date | null }): PauseWindow | null {
  if (!t.automationPausedFrom || !t.automationResumedAt) return null;
  return { from: t.automationPausedFrom, until: t.automationResumedAt };
}

export function isInPauseWindow(at: Date, w: PauseWindow): boolean {
  return at.getTime() >= w.from.getTime() && at.getTime() < w.until.getTime();
}
