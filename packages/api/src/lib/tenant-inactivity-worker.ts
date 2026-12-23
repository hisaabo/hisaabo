/**
 * Emails an organization's owners after 30 days without activity, then weekly,
 * three times at most (hosted, multi-tenant mode only). Activity resets the count
 * (tenant-activity.ts).
 *
 * Each reminder is claimed with one conditional UPDATE before it is sent, so
 * replicas never send the same one twice. If no owner could be emailed the claim
 * is given back and retried a day later.
 */
import { and, asc, eq, inArray, lt, sql } from "drizzle-orm";
import { controlDb, tenants, tenantMembers, users } from "@hisaabo/db";
import { emailService } from "./email.js";
import { OWNER_ROLES } from "./tenant-access.js";
import { logger } from "./logger.js";
import { getApiPublicUrl } from "./public-url.js";
import {
  INACTIVITY_REMINDER_AFTER_DAYS,
  INACTIVITY_REMINDER_INTERVAL_DAYS,
  MAX_INACTIVITY_REMINDERS,
  inactivityPolicyEnabled,
} from "./tenant-inactivity-policy.js";

const TICK_MS = 60 * 60 * 1000;
const BATCH_SIZE = 50;
let timer: ReturnType<typeof setInterval> | null = null;
let inFlight = false;

const days = (n: number) => sql`make_interval(days => ${n})`;

/** Idle long enough, reminders left in this idle period, and the next one is due. */
const reminderDue = and(
  eq(tenants.status, "active"),
  lt(tenants.inactiveReminderCount, MAX_INACTIVITY_REMINDERS),
  sql`${tenants.lastActivityAt} <= now() - ${days(INACTIVITY_REMINDER_AFTER_DAYS)}`,
  sql`(${tenants.inactiveReminderNextAt} IS NULL OR ${tenants.inactiveReminderNextAt} <= now())`,
);

async function remindOwners(tenantId: string): Promise<void> {
  const [claim] = await controlDb
    // cache-guard: reminder bookkeeping does not change cached tenant authorization fields.
    .update(tenants)
    .set({
      inactiveReminderCount: sql`${tenants.inactiveReminderCount} + 1`,
      inactiveReminderNextAt: sql`now() + ${days(INACTIVITY_REMINDER_INTERVAL_DAYS)}`,
    })
    .where(and(eq(tenants.id, tenantId), reminderDue))
    .returning({
      name: tenants.name,
      count: tenants.inactiveReminderCount,
      lastActivityAt: tenants.lastActivityAt,
      idleDays: sql<number>`floor(extract(epoch FROM now() - ${tenants.lastActivityAt}) / 86400)::int`,
    });
  if (!claim) return; // someone returned, or another replica has it

  let sent = 0;
  try {
    // Unverified addresses may belong to someone who never signed up.
    const owners = await controlDb
      .select({ email: users.email })
      .from(tenantMembers)
      .innerJoin(users, eq(users.id, tenantMembers.userId))
      .where(and(
        eq(tenantMembers.tenantId, tenantId),
        inArray(tenantMembers.role, [...OWNER_ROLES]),
        eq(users.emailVerified, true),
      ));
    const url = (process.env.APP_URL || getApiPublicUrl()).replace(/\/$/, "");
    for (const { email } of owners) {
      try {
        await emailService.sendNotification(email, {
          title: `Your Hisaabo organization has been inactive for ${claim.idleDays} days`,
          body:
            `No one has signed in to "${claim.name}" for ${claim.idleDays} days, so its recurring invoices and payment ` +
            "reminders are paused. Sign in to resume them. Invoices that came due during the pause are not created " +
            "automatically: they are listed as skipped in each template's history.",
          url,
          locale: "en",
        });
        sent++;
      } catch (err) {
        logger.warn({ err, tenantId }, "[tenant-inactivity] could not email an owner");
      }
    }
  } catch (err) {
    logger.warn({ err, tenantId }, "[tenant-inactivity] reminder failed");
  }

  if (sent > 0) {
    logger.info({ tenantId, sent, reminder: claim.count }, "[tenant-inactivity] sent inactivity reminder");
    return;
  }
  await controlDb
    // cache-guard: reminder bookkeeping does not change cached tenant authorization fields.
    .update(tenants)
    .set({
      inactiveReminderCount: sql`${tenants.inactiveReminderCount} - 1`,
      inactiveReminderNextAt: sql`now() + ${days(1)}`,
    })
    // Not if someone returned meanwhile: that reset the count.
    .where(and(eq(tenants.id, tenantId), eq(tenants.inactiveReminderCount, claim.count)));
  logger.warn({ tenantId }, "[tenant-inactivity] no owner was emailed; retrying in a day");
}

/** One pass over the organizations that are due a reminder. */
export async function sendInactivityReminders(): Promise<void> {
  const due = await controlDb
    .select({ id: tenants.id })
    .from(tenants)
    .where(reminderDue)
    .orderBy(asc(tenants.lastActivityAt))
    .limit(BATCH_SIZE);
  for (const { id } of due) await remindOwners(id);
}

async function tick(): Promise<void> {
  if (inFlight) return;
  inFlight = true;
  try {
    await sendInactivityReminders();
  } catch (err) {
    logger.error({ err }, "[tenant-inactivity] worker tick failed");
  } finally {
    inFlight = false;
  }
}

export function startTenantInactivityWorker(): void {
  if (timer || !inactivityPolicyEnabled()) return;
  if (process.env.NODE_ENV === "production" && !process.env.RESEND_API_KEY) {
    logger.warn("[tenant-inactivity] RESEND_API_KEY is not set; inactivity reminders are off");
    return;
  }
  timer = setInterval(() => { void tick(); }, TICK_MS);
  timer.unref();
  logger.info("[tenant-inactivity] reminder worker started (hourly)");
}

export function stopTenantInactivityWorker(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
