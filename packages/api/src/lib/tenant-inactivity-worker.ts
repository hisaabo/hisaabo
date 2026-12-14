/**
 * Tenant inactivity worker.
 *
 * Sends one reminder to the organization's owner after 30 days without
 * human-authenticated activity. A database lease prevents replicas from
 * sending the same reminder concurrently; expired leases are retried.
 */
import { and, eq, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { controlDb, tenants, tenantMembers, users } from "@hisaabo/db";
import { emailService } from "./email.js";
import { OWNER_ROLES } from "./tenant-access.js";
import { logger } from "./logger.js";
import { getApiPublicUrl } from "./public-url.js";
import { shouldSendTenantInactivityReminder } from "./tenant-inactivity-policy.js";

const TICK_MS = 60 * 60 * 1000;
const CLAIM_LEASE_MS = 15 * 60 * 1000;
const BATCH_SIZE = 50;
let timer: ReturnType<typeof setInterval> | null = null;
let inFlight = false;

async function sendReminder(tenantId: string): Promise<void> {
  const [claimed] = await controlDb
    // cache-guard: reminder lease/timestamps do not change cached tenant authorization fields.
    .update(tenants)
    .set({ inactiveReminderClaimedAt: new Date() })
    .where(and(
      eq(tenants.id, tenantId),
      eq(tenants.status, "active"),
      sql`${tenants.lastActivityAt} <= now() - interval '30 days'`,
      isNull(tenants.inactiveReminderSentAt),
      or(
        isNull(tenants.inactiveReminderClaimedAt),
        lt(tenants.inactiveReminderClaimedAt, sql`now() - make_interval(secs => ${CLAIM_LEASE_MS / 1000})`),
      ),
    ))
    .returning({ id: tenants.id });

  if (!claimed) return;

  try {
    const [tenant] = await controlDb
      .select({
        id: tenants.id,
        name: tenants.name,
        lastActivityAt: tenants.lastActivityAt,
        reminderSentAt: tenants.inactiveReminderSentAt,
      })
      .from(tenants)
      .where(eq(tenants.id, tenantId))
      .limit(1);

    if (!tenant || !shouldSendTenantInactivityReminder(tenant.lastActivityAt, tenant.reminderSentAt)) {
      await controlDb
        // cache-guard: reminder lease/timestamps do not change cached tenant authorization fields.
        .update(tenants)
        .set({ inactiveReminderClaimedAt: null })
        .where(eq(tenants.id, tenantId));
      return;
    }

    const [owner] = await controlDb
      .select({ email: users.email })
      .from(tenantMembers)
      .innerJoin(users, eq(users.id, tenantMembers.userId))
      .where(and(
        eq(tenantMembers.tenantId, tenantId),
        inArray(tenantMembers.role, [...OWNER_ROLES]),
      ))
      .orderBy(tenantMembers.createdAt)
      .limit(1);

    if (!owner?.email) {
      logger.warn({ tenantId }, "[tenant-inactivity] no owner email found; reminder will be retried");
      await controlDb
        // cache-guard: reminder lease/timestamps do not change cached tenant authorization fields.
        .update(tenants)
        .set({ inactiveReminderClaimedAt: null })
        .where(eq(tenants.id, tenantId));
      return;
    }

    // Console email is useful in development. In production, never mark a
    // reminder sent unless Resend is configured and the provider call succeeds.
    if (process.env.NODE_ENV === "production" && !process.env.RESEND_API_KEY) {
      throw new Error("RESEND_API_KEY is not configured");
    }

    const appUrl = (process.env.APP_URL || getApiPublicUrl()).replace(/\/$/, "");
    await emailService.sendNotification(owner.email, {
      title: "Your Hisaabo organization has been inactive for 30 days",
      body: `No one has signed in to "${tenant.name}" for 30 days. Sign in to Hisaabo to resume your organization's automated activity.`,
      url: appUrl,
      locale: "en",
    });

    // Do not overwrite a concurrent sign-in that reset the inactivity period.
    await controlDb
        // cache-guard: reminder lease/timestamps do not change cached tenant authorization fields.
        .update(tenants)
      .set({ inactiveReminderSentAt: new Date(), inactiveReminderClaimedAt: null })
      .where(and(
        eq(tenants.id, tenantId),
        eq(tenants.status, "active"),
        sql`${tenants.lastActivityAt} <= now() - interval '30 days'`,
        isNull(tenants.inactiveReminderSentAt),
      ));
    logger.info({ tenantId, email: owner.email }, "[tenant-inactivity] sent inactivity reminder");
  } catch (err) {
    await controlDb
        // cache-guard: reminder lease/timestamps do not change cached tenant authorization fields.
        .update(tenants)
      .set({ inactiveReminderClaimedAt: null })
      .where(eq(tenants.id, tenantId))
      .catch((releaseErr) => {
        logger.error({ releaseErr, tenantId }, "[tenant-inactivity] failed to release reminder claim");
      });
    logger.warn({ err, tenantId }, "[tenant-inactivity] reminder failed; will retry");
  }
}

async function tick(): Promise<void> {
  if (inFlight) return;
  inFlight = true;
  try {
    const idleTenants = await controlDb
      .select({ id: tenants.id })
      .from(tenants)
      .where(and(
        eq(tenants.status, "active"),
        sql`${tenants.lastActivityAt} <= now() - interval '30 days'`,
        isNull(tenants.inactiveReminderSentAt),
        or(
          isNull(tenants.inactiveReminderClaimedAt),
          lt(tenants.inactiveReminderClaimedAt, sql`now() - make_interval(secs => ${CLAIM_LEASE_MS / 1000})`),
        ),
      ))
      .limit(BATCH_SIZE);

    for (const tenant of idleTenants) {
      await sendReminder(tenant.id);
    }
  } catch (err) {
    logger.error({ err }, "[tenant-inactivity] worker tick failed");
  } finally {
    inFlight = false;
  }
}

export function startTenantInactivityWorker(): void {
  if (timer) return;
  timer = setInterval(() => { void tick(); }, TICK_MS);
  timer.unref();
  setTimeout(() => { void tick(); }, 15_000).unref();
  logger.info("[tenant-inactivity] reminder worker started (hourly)");
}

export function stopTenantInactivityWorker(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
