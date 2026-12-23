/**
 * The inactivity policy against a real database: activity tracking, the pause of
 * background jobs, skipped recurring invoices on return, and the owner reminders.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, inArray, sql } from "drizzle-orm";
import { controlDb, getTenantDb, invoices, recurringInvoiceRuns, recurringInvoiceTemplates, tenants, users } from "@hisaabo/db";

const visits = vi.hoisted(() => ({ ids: [] as string[] }));
vi.mock("@hisaabo/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@hisaabo/db")>()),
  // Records the visit instead of connecting: test tenants have no database of their own.
  withDedicatedTenantDb: async (id: string) => { visits.ids.push(id); return 0; },
}));

import { emailService } from "../../lib/email.js";
import { sweepIdempotencyKeysEverywhere } from "../../lib/idempotency-sweep.js";
import { processDueTemplates } from "../../lib/recurring-invoice-scheduler.js";
import { _resetTenantActivityThrottle, touchTenantActivity } from "../../lib/tenant-activity.js";
import { DAY_MS } from "../../lib/tenant-inactivity-policy.js";
import { sendInactivityReminders } from "../../lib/tenant-inactivity-worker.js";
import { addMember, createTenant, createTestWorld, createUser } from "../helpers/fixtures.js";
import { closeTestDb, truncateAllTables } from "../helpers/test-db.js";

const daysAgo = (n: number) => new Date(Date.now() - n * DAY_MS);
const row = async (id: string) => (await controlDb.select().from(tenants).where(eq(tenants.id, id)))[0]!;
const send = vi.spyOn(emailService, "sendNotification");

beforeEach(async () => {
  await truncateAllTables();
  vi.stubEnv("MULTI_TENANT", "true");
  _resetTenantActivityThrottle();
  visits.ids = [];
  send.mockReset().mockResolvedValue(undefined);
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });
afterAll(async () => { await truncateAllTables(); await closeTestDb(); });

async function idleOrg(days: number, overrides: Partial<typeof tenants.$inferInsert> = {}) {
  const owner = await createUser();
  await controlDb.update(users).set({ emailVerified: true }).where(eq(users.id, owner.id));
  const tenant = await createTenant({ lastActivityAt: daysAgo(days), ...overrides });
  await addMember(tenant.id, owner.id, "owner");
  return { owner, tenant };
}

describe("activity tracking", () => {
  it("a member's return records the pause and resets the reminders", async () => {
    const { owner, tenant } = await idleOrg(35, { inactiveReminderCount: 1, inactiveReminderNextAt: daysAgo(-25) });
    touchTenantActivity(tenant.id, owner.id);
    await vi.waitFor(async () => expect((await row(tenant.id)).inactiveReminderCount).toBe(0));
    const t = await row(tenant.id);
    expect(t.inactiveReminderNextAt).toBeNull();
    expect(Math.abs(t.automationPausedFrom!.getTime() - daysAgo(28).getTime())).toBeLessThan(60_000);
    expect(t.automationResumedAt).toEqual(t.lastActivityAt);
    expect(Date.now() - t.lastActivityAt.getTime()).toBeLessThan(60_000);
  });

  it("a return within seven days records no pause", async () => {
    const { owner, tenant } = await idleOrg(6);
    touchTenantActivity(tenant.id, owner.id);
    await vi.waitFor(async () => expect((await row(tenant.id)).lastActivityAt.getTime()).toBeGreaterThan(daysAgo(1).getTime()));
    expect((await row(tenant.id)).automationPausedFrom).toBeNull();
  });

  it("a non-member neither counts nor blocks a member's touch right after", async () => {
    const { owner, tenant } = await idleOrg(35);
    const stranger = await createUser();
    touchTenantActivity(tenant.id, stranger.id);
    await new Promise((r) => setTimeout(r, 200));
    expect((await row(tenant.id)).automationResumedAt).toBeNull();
    touchTenantActivity(tenant.id, owner.id);
    await vi.waitFor(async () => expect((await row(tenant.id)).automationResumedAt).not.toBeNull());
  });

  it("writes nothing on a self-hosted install", async () => {
    vi.stubEnv("MULTI_TENANT", "");
    const { owner, tenant } = await idleOrg(35);
    touchTenantActivity(tenant.id, owner.id);
    await new Promise((r) => setTimeout(r, 200));
    expect((await row(tenant.id)).automationResumedAt).toBeNull();
  });
});

describe("paused background jobs", () => {
  it("the idempotency sweep leaves idle organizations alone", async () => {
    const idle = await idleOrg(8);
    const busy = await idleOrg(1);
    await sweepIdempotencyKeysEverywhere();
    expect(visits.ids).toContain(busy.tenant.id);
    expect(visits.ids).not.toContain(idle.tenant.id);
  });

  it("the recurring scheduler, collections sweep and dispatcher do too, but the dispatcher still visits hourly", async () => {
    const idle = await idleOrg(8);
    const busy = await idleOrg(1);
    vi.resetModules(); // the scheduler reads MULTI_TENANT when it loads
    const scheduler = await import("../../lib/recurring-invoice-scheduler.js");
    const sweep = await import("../../lib/notifications/collections-sweep.js");
    const dispatcher = await import("../../lib/notifications/dispatcher.js");
    // Only the interval is faked; the clock starts inside the collections sweep's window.
    const start = new Date(); start.setUTCHours(4, 35, 0, 0); // 10:05 IST
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"], now: start });
    const run = async (go: () => void, stop: () => void, ms: number) => {
      visits.ids = [];
      go();
      vi.advanceTimersByTime(ms);
      await vi.waitFor(() => expect(visits.ids).toContain(busy.tenant.id));
      stop();
      return [...visits.ids];
    };

    expect(await run(scheduler.startRecurringScheduler, scheduler.stopRecurringScheduler, 60_000)).not.toContain(idle.tenant.id);
    const { startCollectionsSweep, stopCollectionsSweep } = sweep;
    expect(await run(startCollectionsSweep, stopCollectionsSweep, 60 * 60_000)).not.toContain(idle.tenant.id);

    const { startNotificationDispatcher: go, stopNotificationDispatcher: stop } = dispatcher;
    expect(await run(go, stop, 3_000)).toContain(idle.tenant.id); // first full sweep prunes
    await new Promise((r) => setTimeout(r, 100));
    vi.setSystemTime(Date.now() + 61_000);
    expect(await run(go, stop, 3_000)).not.toContain(idle.tenant.id);
    await new Promise((r) => setTimeout(r, 100));
    vi.setSystemTime(Date.now() + 61 * 60_000);
    expect(await run(go, stop, 3_000)).toContain(idle.tenant.id);
  });
});

describe("recurring invoices after a pause", () => {
  async function dailyTemplate(startedDaysAgo: number, extra: Partial<typeof recurringInvoiceTemplates.$inferInsert> = {}) {
    const world = await createTestWorld();
    const db = await getTenantDb("single");
    const [tpl] = await db.insert(recurringInvoiceTemplates).values({
      businessId: world.business1.id,
      partyId: world.party1.id,
      name: "Daily",
      type: "sale",
      frequency: "custom",
      customIntervalDays: 1,
      startDate: daysAgo(startedDaysAgo),
      nextRunDate: daysAgo(startedDaysAgo),
      lineItems: [{ itemName: "Fee", quantity: "1", unitPrice: "100.00", taxPercent: "0", discountPercent: "0" }],
      additionalCharges: "0",
      ...extra,
    }).returning();
    const after = async () => {
      const runs = await db.select().from(recurringInvoiceRuns).where(eq(recurringInvoiceRuns.templateId, tpl!.id));
      const [t] = await db.select().from(recurringInvoiceTemplates).where(eq(recurringInvoiceTemplates.id, tpl!.id));
      const ids = runs.flatMap((r) => (r.invoiceId ? [r.invoiceId] : []));
      const billed = ids.length ? await db.select().from(invoices).where(inArray(invoices.id, ids)) : [];
      return { t: t!, billed: billed.length, skipped: runs.filter((r) => r.status === "skipped_inactive").length };
    };
    return { db, after };
  }

  it("skips every occurrence of a 60-day pause at once and resumes at the next date", async () => {
    const { db, after } = await dailyTemplate(60.5);
    await processDueTemplates(db, { from: daysAgo(61), until: new Date() });
    const r = await after();
    expect(r).toMatchObject({ billed: 0, skipped: 61 });
    expect(r.t).toMatchObject({ status: "active", totalRuns: 0 });
    expect(r.t.nextRunDate.getTime()).toBeGreaterThan(Date.now());
    await processDueTemplates(db, { from: daysAgo(61), until: new Date() });
    expect(await after()).toMatchObject({ billed: 0, skipped: 61 });
  });

  it("still bills what came due before the pause and after the return", async () => {
    const { db, after } = await dailyTemplate(10.5);
    // due 10.5, 9.5 … 0.5 days ago; paused from 9 to 2 days ago
    await processDueTemplates(db, { from: daysAgo(9), until: daysAgo(2) });
    expect(await after()).toMatchObject({ billed: 4, skipped: 7 });
  });

  it("completes a template whose end date passed during the pause", async () => {
    const { db, after } = await dailyTemplate(20.5, { endDate: daysAgo(10) });
    await processDueTemplates(db, { from: daysAgo(21), until: new Date() });
    const r = await after();
    expect(r.t.status).toBe("completed");
    expect(r.billed).toBe(0);
  });

  it("closes a template that was already finished without logging skips", async () => {
    const { db, after } = await dailyTemplate(20.5, { maxRuns: 3, totalRuns: 3 });
    await processDueTemplates(db, { from: daysAgo(21), until: new Date() });
    const r = await after();
    expect(r).toMatchObject({ billed: 0, skipped: 0 });
    expect(r.t.status).toBe("completed");
  });
});

describe("owner reminders", () => {
  it("emails every verified owner, and nobody else", async () => {
    const { owner, tenant } = await idleOrg(31);
    const [second, unverified, staff] = [await createUser(), await createUser(), await createUser()];
    await controlDb.update(users).set({ emailVerified: true }).where(inArray(users.id, [second.id, staff.id]));
    await controlDb.update(users).set({ emailVerified: false }).where(eq(users.id, unverified.id));
    await addMember(tenant.id, second.id, "owner");
    await addMember(tenant.id, unverified.id, "owner");
    await addMember(tenant.id, staff.id, "member");
    await sendInactivityReminders();
    expect(send.mock.calls.map((c) => c[0]).sort()).toEqual([owner.email, second.email].sort());
    expect(send.mock.calls[0]![1].body).toContain("31 days");
  });

  /** Moves the organization `days` into the future by ageing its timestamps. */
  async function pass(id: string, days: number) {
    await controlDb.update(tenants).set({
      lastActivityAt: sql`${tenants.lastActivityAt} - make_interval(days => ${days})`,
      inactiveReminderNextAt: sql`${tenants.inactiveReminderNextAt} - make_interval(days => ${days})`,
    }).where(eq(tenants.id, id));
  }

  it("sends weekly from day 30, three at most", async () => {
    const { tenant } = await idleOrg(29);
    const sentOn: number[] = [];
    for (let day = 29; day <= 120; day++) {
      const before = send.mock.calls.length;
      await sendInactivityReminders();
      if (send.mock.calls.length > before) sentOn.push(day);
      await pass(tenant.id, 1);
    }
    expect(sentOn).toEqual([30, 37, 44]);
  });

  it("starts over when someone returns and the organization goes idle again", async () => {
    const { owner, tenant } = await idleOrg(30);
    for (let week = 0; week < 5; week++) {
      await sendInactivityReminders();
      await pass(tenant.id, 7);
    }
    expect(send).toHaveBeenCalledTimes(3);

    touchTenantActivity(tenant.id, owner.id);
    await vi.waitFor(async () => expect((await row(tenant.id)).inactiveReminderCount).toBe(0));
    await pass(tenant.id, 29);
    await sendInactivityReminders();
    expect(send).toHaveBeenCalledTimes(3);
    await pass(tenant.id, 1);
    await sendInactivityReminders();
    expect(send).toHaveBeenCalledTimes(4);
  });

  it("concurrent replicas send one reminder", async () => {
    await idleOrg(31);
    await Promise.all([1, 2, 3, 4].map(() => sendInactivityReminders()));
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("does not email organizations idle for less than 30 days, or suspended ones", async () => {
    await idleOrg(29);
    await idleOrg(40, { status: "suspended" });
    await sendInactivityReminders();
    expect(send).not.toHaveBeenCalled();
  });

  it("gives the reminder back when no owner could be emailed", async () => {
    const { tenant } = await idleOrg(31);
    send.mockRejectedValue(new Error("Resend is down"));
    await sendInactivityReminders();
    const t = await row(tenant.id);
    expect(t.inactiveReminderCount).toBe(0);
    expect(t.inactiveReminderNextAt!.getTime()).toBeGreaterThan(Date.now());
    expect(t.inactiveReminderNextAt!.getTime()).toBeLessThan(daysAgo(-1.1).getTime());
  });
});
