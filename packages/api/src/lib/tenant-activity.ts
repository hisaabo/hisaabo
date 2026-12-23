/**
 * Records that a signed-in member used an organization (`tenants.last_activity_at`),
 * which is what the inactivity policy measures. Coming back after a pause also
 * records the pause window and resets the reminders, in the same statement.
 */
import { and, eq, exists, lt, sql } from "drizzle-orm";
import { controlDb, tenants, tenantMembers } from "@hisaabo/db";
import { logger } from "./logger.js";
import { AUTOMATION_PAUSE_AFTER_DAYS, inactivityPolicyEnabled } from "./tenant-inactivity-policy.js";

const TOUCH_INTERVAL_MS = 5 * 60_000;
const TOUCH_MAP_MAX = 5000;
// Keyed by member, not organization: a removed member's leftover session is
// rejected by the query below and must not use up the real members' turn.
const lastTouched = new Map<string, number>();

/** Test helper. */
export function _resetTenantActivityThrottle(): void {
  lastTouched.clear();
}

/** Fire-and-forget: never delays or fails the request. */
export function touchTenantActivity(tenantId: string, userId: string): void {
  if (!inactivityPolicyEnabled()) return;
  const key = `${tenantId}:${userId}`;
  const now = Date.now();
  const prev = lastTouched.get(key);
  if (prev !== undefined && now - prev < TOUCH_INTERVAL_MS) return;
  lastTouched.delete(key);
  lastTouched.set(key, now);
  if (lastTouched.size > TOUCH_MAP_MAX) lastTouched.delete(lastTouched.keys().next().value!);

  const pauseStart = sql`${tenants.lastActivityAt} + make_interval(days => ${AUTOMATION_PAUSE_AFTER_DAYS})`;
  // cache-guard: only inactivity metadata changes; cached authorization fields are untouched
  controlDb
    .update(tenants)
    .set({
      lastActivityAt: sql`now()`,
      automationPausedFrom: sql`CASE WHEN ${pauseStart} <= now() THEN ${pauseStart} ELSE ${tenants.automationPausedFrom} END`,
      automationResumedAt: sql`CASE WHEN ${pauseStart} <= now() THEN now() ELSE ${tenants.automationResumedAt} END`,
      inactiveReminderCount: 0,
      inactiveReminderNextAt: null,
    })
    .where(and(
      eq(tenants.id, tenantId),
      eq(tenants.status, "active"),
      lt(tenants.lastActivityAt, sql`now() - make_interval(secs => ${TOUCH_INTERVAL_MS / 1000})`),
      exists(controlDb.select({ one: sql`1` }).from(tenantMembers).where(and(
        eq(tenantMembers.tenantId, tenantId),
        eq(tenantMembers.userId, userId),
      ))),
    ))
    .catch((err) => {
      lastTouched.delete(key);
      logger.warn({ err, tenantId }, "Failed to update tenant activity");
    });
}
