/**
 * In-process scheduler for recurring invoices.
 * Ticks every 60 seconds, finds due templates, and generates invoices.
 *
 * Concurrency: each occurrence is claimed and generated inside ONE transaction
 * that holds the template's row lock (`SELECT ... FOR UPDATE SKIP LOCKED`), so
 * a second runner (another replica, or an overlapping tick) skips the template
 * instead of generating the same invoice. `recurring_run_occurrence_uniq` is
 * the database-level backstop.
 *
 * Multi-tenant: every tenant is visited with its own short-lived, single
 * connection client (`withDedicatedTenantDb`), not through the shared pool
 * cache, so a sweep over hundreds of tenants cannot evict the pools that live
 * requests are using.
 */

import { eq, and, sql, gte, lte, asc, desc } from "drizzle-orm";
import {
  getTenantDb,
  withDedicatedTenantDb,
  controlDb,
  tenants,
  recurringInvoiceTemplates,
  recurringInvoiceRuns,
} from "@hisaabo/db";
import {
  generateInvoiceInTx,
  isScheduleFinished,
  toTemplateRow,
  computeNextRunDate,
  templateAnchor,
  type TenantTx,
} from "./recurring-invoice-generator.js";
import { RECURRING_RUNS_PER_MONTH_FREE } from "./plan-limits.js";
import { businessYearMonth, businessMonthStart, businessDateOf } from "@hisaabo/shared";

import {
  inactivityPolicyColumns,
  isInPauseWindow,
  pauseWindowOf,
  shouldPauseTenantAutomation,
  type PauseWindow,
} from "./tenant-inactivity-policy.js";

const TICK_MS = 60_000; // 60 seconds
const MAX_CATCHUP = 12; // Max invoices per template per tick to prevent runaway loops
const MAX_TEMPLATES_PER_TICK = 50; // Per tenant database; the rest are picked up on the next tick
const OCCURRENCE_INDEX = "recurring_run_occurrence_uniq";
const isMultiTenant = process.env.MULTI_TENANT === "true";
let timer: ReturnType<typeof setInterval> | null = null;
let tickInFlight = false;

type SchedulerDb = Awaited<ReturnType<typeof getTenantDb>>;

async function tick() {
  if (tickInFlight) return;
  tickInFlight = true;
  try {
    if (!isMultiTenant) {
      const db = await getTenantDb("single");
      await processDueTemplates(db);
    } else {
      const activeTenants = await controlDb
        .select({ id: tenants.id, ...inactivityPolicyColumns })
        .from(tenants)
        .where(eq(tenants.status, "active"));

      for (const tenant of activeTenants) {
        if (shouldPauseTenantAutomation(tenant.lastActivityAt)) continue;
        try {
          await withDedicatedTenantDb(tenant.id, (db) => processDueTemplates(db, pauseWindowOf(tenant)));
        } catch (err) {
          console.error(`[recurring-scheduler] tenant ${tenant.id} error:`, err);
        }
      }
    }
  } catch (err) {
    console.error("[recurring-scheduler] tick error:", err);
  } finally {
    tickInFlight = false;
  }
}

/**
 * True when `err` is the occurrence backstop firing: another runner consumed
 * this occurrence between our claim and our commit. Not a failure.
 */
function isOccurrenceConflict(err: unknown): boolean {
  let e: unknown = err;
  for (let depth = 0; e && depth < 5; depth++) {
    const x = e as { code?: string; constraint_name?: string; cause?: unknown };
    if (x.code === "23505" && x.constraint_name === OCCURRENCE_INDEX) return true;
    e = x.cause;
  }
  return false;
}

/**
 * Consumes ONE occurrence of a due template: claims the row (skipping it when
 * another runner holds it or it is no longer due), then either records a
 * plan-limit skip or generates the invoice, all in a single transaction.
 *
 * Returns true when the template may have another occurrence due right now
 * (catch-up), false to stop.
 */
async function processOccurrence(db: SchedulerDb, templateId: string, paused: PauseWindow | null): Promise<boolean> {
  const claimed: { tpl?: typeof recurringInvoiceTemplates.$inferSelect } = {};
  try {
    return await db.transaction(async (tx) => {
      const [tpl] = await tx.select()
        .from(recurringInvoiceTemplates)
        .where(and(
          eq(recurringInvoiceTemplates.id, templateId),
          eq(recurringInvoiceTemplates.status, "active"),
          lte(recurringInvoiceTemplates.nextRunDate, new Date()),
        ))
        .for("update", { skipLocked: true });
      if (!tpl) return false; // no longer due, or another runner holds the lock
      claimed.tpl = tpl;

      // The end date or maximum may have been lowered since the last run: close it unbilled.
      if (isScheduleFinished(toTemplateRow(tpl))) {
        await tx.update(recurringInvoiceTemplates)
          .set({ status: "completed", updatedAt: new Date() })
          .where(eq(recurringInvoiceTemplates.id, tpl.id));
        return false;
      }

      if (paused && isInPauseWindow(tpl.nextRunDate, paused)) return skipPausedOccurrences(tx, tpl, paused);

      // the plan limit counts runs in the current calendar month on the business (IST) calendar
      const { year: nowYear, month: nowMonth } = businessYearMonth(new Date());
      const monthStart = businessMonthStart(nowYear, nowMonth);

      const [{ count }] = await tx.select({ count: sql<number>`count(*)::int` })
        .from(recurringInvoiceRuns)
        .where(and(
          eq(recurringInvoiceRuns.businessId, tpl.businessId),
          eq(recurringInvoiceRuns.status, "success"),
          gte(recurringInvoiceRuns.executedAt, monthStart),
        ));

      if (count >= RECURRING_RUNS_PER_MONTH_FREE) {
        await tx.insert(recurringInvoiceRuns).values({
          templateId: tpl.id,
          businessId: tpl.businessId,
          status: "skipped_limit",
          errorMessage: `Monthly limit of ${RECURRING_RUNS_PER_MONTH_FREE} runs reached`,
          scheduledFor: tpl.nextRunDate,
        });
        await tx.update(recurringInvoiceTemplates)
          .set({
            nextRunDate: computeNextRunDate(tpl.nextRunDate, tpl.frequency, tpl.customIntervalDays, templateAnchor(tpl)),
            updatedAt: new Date(),
          })
          .where(eq(recurringInvoiceTemplates.id, tpl.id));
        return false; // Plan limit exhausted for this business this month — stop catch-up
      }

      await generateInvoiceInTx(tx, toTemplateRow(tpl));

      const [updated] = await tx.select({
        nextRunDate: recurringInvoiceTemplates.nextRunDate,
        status: recurringInvoiceTemplates.status,
        endDate: recurringInvoiceTemplates.endDate,
      })
        .from(recurringInvoiceTemplates)
        .where(eq(recurringInvoiceTemplates.id, tpl.id))
        .limit(1);

      const now = new Date();
      if (!updated || updated.status !== "active") return false;
      if (updated.endDate && updated.endDate <= now) return false;
      return updated.nextRunDate <= now;
    });
  } catch (err) {
    if (isOccurrenceConflict(err)) {
      // The transaction rolled back, so nothing was generated twice; the run record that is
      // already there stands. Whose is it? Another runner that consumed the occurrence just
      // now advanced the template, and there is nothing to do. But a record from earlier (a
      // "Run now", or a skip, on an occurrence the template was later moved back onto) leaves
      // the template due on it with nothing to advance it: it would conflict on every tick for
      // ever. Advance it past the occurrence.
      return resolveOccurrenceConflict(db, templateId, claimed.tpl?.nextRunDate);
    }

    const message = err instanceof Error ? err.message : String(err);
    const { tpl } = claimed;
    if (tpl && (await alreadyRecordedFailure(db, tpl.id, tpl.nextRunDate, message))) {
      // A template that cannot generate stays due and is retried every tick;
      // record the failure once, not once a minute for ever.
      console.warn(`[recurring-scheduler] template ${templateId} is still failing with the recorded error: ${message}`);
      return false;
    }

    console.error(`[recurring-scheduler] Failed to generate invoice for template ${templateId}:`, err);
    if (tpl) {
      // The failed transaction is rolled back, so record the failure on its own.
      await db.insert(recurringInvoiceRuns).values({
        templateId: tpl.id,
        businessId: tpl.businessId,
        status: "failed",
        errorMessage: message,
        scheduledFor: tpl.nextRunDate,
      }).catch(() => {}); // Don't let logging failure crash the loop
    }
    return false; // Stop catch-up on error to avoid cascading failures
  }
}

/**
 * The template came due while its organization was paused for inactivity: record
 * every occurrence inside the pause as `skipped_inactive` and move the template
 * past them, without billing any. Runs in the caller's transaction, under the
 * template's row lock. Returns true when an occurrence after the pause is due now.
 */
async function skipPausedOccurrences(
  tx: TenantTx,
  tpl: typeof recurringInvoiceTemplates.$inferSelect,
  paused: PauseWindow,
): Promise<boolean> {
  const anchor = templateAnchor(tpl);
  const skipped: Date[] = [];
  let next = tpl.nextRunDate;
  let finished = false;
  while (!finished && isInPauseWindow(next, paused)) {
    skipped.push(next);
    const following = computeNextRunDate(next, tpl.frequency, tpl.customIntervalDays, anchor);
    if (following.getTime() <= next.getTime()) throw new Error(`Recurring schedule does not advance: ${tpl.frequency}`);
    next = following;
    finished = isScheduleFinished({ ...toTemplateRow(tpl), nextRunDate: next });
  }
  await tx.insert(recurringInvoiceRuns).values(skipped.map((scheduledFor) => ({
    templateId: tpl.id,
    businessId: tpl.businessId,
    status: "skipped_inactive" as const,
    errorMessage: "Skipped: automation was paused because nobody signed in to the organization",
    scheduledFor,
  })));
  await tx.update(recurringInvoiceTemplates)
    .set({ nextRunDate: next, status: finished ? "completed" : undefined, updatedAt: new Date() })
    .where(eq(recurringInvoiceTemplates.id, tpl.id));
  return !finished && next.getTime() <= Date.now();
}

/**
 * The occurrence `claimedOccurrence` of a template could not be consumed because a run for it is already
 * recorded (`recurring_run_occurrence_uniq`). Looks at the template again under its row lock (waiting for
 * a concurrent runner to commit): if it has moved on, that runner consumed the occurrence and all is well;
 * if it is still due on that very occurrence, nothing will ever advance it, so advance it past the
 * occurrence without billing it again. Returns true when the template is due again right away (catch-up).
 */
export async function resolveOccurrenceConflict(db: SchedulerDb, templateId: string, claimedOccurrence: Date | undefined): Promise<boolean> {
  try {
    return await db.transaction(async (tx) => {
      const [tpl] = await tx.select()
        .from(recurringInvoiceTemplates)
        .where(eq(recurringInvoiceTemplates.id, templateId))
        .for("update");
      if (!tpl || tpl.status !== "active") return false;
      if (!claimedOccurrence || tpl.nextRunDate.getTime() !== claimedOccurrence.getTime()) {
        console.warn(
          `[recurring-scheduler] template ${templateId}: occurrence ${claimedOccurrence?.toISOString() ?? "?"} ` +
            `was consumed by another run (${OCCURRENCE_INDEX}); skipped`,
        );
        return false;
      }
      const next = computeNextRunDate(tpl.nextRunDate, tpl.frequency, tpl.customIntervalDays, templateAnchor(tpl));
      const finished = !!tpl.endDate && businessDateOf(next) > businessDateOf(tpl.endDate);
      await tx.update(recurringInvoiceTemplates)
        .set({ nextRunDate: next, status: finished ? "completed" : undefined, updatedAt: new Date() })
        .where(eq(recurringInvoiceTemplates.id, templateId));
      console.warn(
        `[recurring-scheduler] template ${templateId}: occurrence ${tpl.nextRunDate.toISOString()} already has a run recorded ` +
          `(${OCCURRENCE_INDEX}) and nothing had advanced the template; advanced it to ${next.toISOString()} without billing it again`,
      );
      return !finished && next.getTime() <= Date.now();
    });
  } catch (err) {
    console.error(`[recurring-scheduler] template ${templateId}: could not resolve the occurrence conflict:`, err);
    return false;
  }
}

/** True when the latest run for this occurrence is already a `failed` run with this very message. */
async function alreadyRecordedFailure(
  db: SchedulerDb,
  templateId: string,
  occurrence: Date,
  message: string,
): Promise<boolean> {
  try {
    const [last] = await db.select({ status: recurringInvoiceRuns.status, errorMessage: recurringInvoiceRuns.errorMessage })
      .from(recurringInvoiceRuns)
      .where(and(
        eq(recurringInvoiceRuns.templateId, templateId),
        eq(recurringInvoiceRuns.scheduledFor, occurrence),
      ))
      .orderBy(desc(recurringInvoiceRuns.executedAt), desc(recurringInvoiceRuns.id))
      .limit(1);
    return last?.status === "failed" && last.errorMessage === message;
  } catch {
    return false; // can't tell: record it
  }
}

/** `paused`: the organization's last inactivity pause; occurrences due inside it are skipped, not billed. */
export async function processDueTemplates(db: SchedulerDb, paused: PauseWindow | null = null) {
  // Unlocked peek at what is due; each template is then claimed under its own
  // row lock (processOccurrence), which is what excludes concurrent runners.
  const due = await db.select({ id: recurringInvoiceTemplates.id })
    .from(recurringInvoiceTemplates)
    .where(and(
      eq(recurringInvoiceTemplates.status, "active"),
      lte(recurringInvoiceTemplates.nextRunDate, new Date()),
    ))
    .orderBy(asc(recurringInvoiceTemplates.nextRunDate))
    .limit(MAX_TEMPLATES_PER_TICK);

  for (const { id } of due) {
    for (let catchup = 0; catchup < MAX_CATCHUP; catchup++) {
      if (!(await processOccurrence(db, id, paused))) break;
    }
  }
}

export function startRecurringScheduler() {
  if (timer) return;
  console.log("[recurring-scheduler] Started (60s interval)");
  timer = setInterval(tick, TICK_MS);
  timer.unref(); // Don't keep process alive just for this timer
}

export function stopRecurringScheduler() {
  if (timer) {
    clearInterval(timer);
    timer = null;
    console.log("[recurring-scheduler] Stopped");
  }
}
