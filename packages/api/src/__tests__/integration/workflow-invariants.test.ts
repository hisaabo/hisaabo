/**
 * Regression tests for invariants of store orders, recurring invoices, ITC, journals,
 * expenses and bank reconciliation that sequences of ordinary requests (and overlapping
 * ones) used to break. Real routers, real Postgres.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { and, eq, sql, type SQL } from "drizzle-orm";
import {
  invoices, bankAccounts, bankTransactions, items, storeOrders, expenses, itcLedgerEntries, chartOfAccounts,
  recurringInvoiceTemplates, recurringInvoiceRuns, bankStatementImports, bankStatementLines,
} from "@hisaabo/db";
import {
  createTestWorld, createItem, createInvoiceWithItems, createBankAccount, createPayment, type TestWorld,
} from "../helpers/fixtures.js";
import { createTestCaller } from "../helpers/create-test-caller.js";
import { getTenantTestDb, truncateAllTables, closeTestDb } from "../helpers/test-db.js";
import { seedChartOfAccounts } from "../../lib/coa-seed.js";
import { processDueTemplates } from "../../lib/recurring-invoice-scheduler.js";

const DAY = 86_400_000;
let world: TestWorld;
let n = 0;
const db = () => getTenantTestDb();
const caller = () => createTestCaller({
  userId: world.ramesh.id, email: world.ramesh.email, name: world.ramesh.name ?? null,
  tenantId: world.tenant1.id, businessId: world.business1.id,
});
const invoice = async (id: string) => (await db().select().from(invoices).where(eq(invoices.id, id)))[0]!;

beforeAll(async () => {
  world = await createTestWorld();
  await seedChartOfAccounts(db(), world.business1.id);
});
afterAll(async () => { await truncateAllTables(); await closeTestDb(); });

async function waitForBlocked(count: number) {
  for (let i = 0; i < 500; i++) {
    const [row] = await db().execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock'`);
    if (row!.n >= count) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`Expected ${count} requests to wait on the lock`);
}

/** Holds `lock`, queues `first` then `second` behind it, then lets both go. */
async function overlapping(lock: SQL, first: () => Promise<unknown>, second: () => Promise<unknown>) {
  const running: Promise<unknown>[] = [];
  await db().transaction(async (tx) => {
    await tx.execute(lock);
    for (const [i, start] of [first, second].entries()) {
      const p = start();
      p.catch(() => {});
      running.push(p);
      await waitForBlocked(i + 1);
    }
  });
  return Promise.allSettled(running);
}

describe("store orders", () => {
  /** 100 in stock, an order for 2, so 98 left. */
  async function placeOrder(status: "pending" | "confirmed" = "pending") {
    const item = await createItem(db(), world.business1.id, { name: `Box ${++n}`, salePrice: "10.00", stockQuantity: "98.000" });
    const { invoice: inv } = await createInvoiceWithItems(db(), world.business1.id, world.party1.id,
      [{ itemId: item.id, itemName: "Box", quantity: "2", unitPrice: "10.00" }], { status: "unfulfilled" });
    const [order] = await db().insert(storeOrders).values({
      businessId: world.business1.id, invoiceId: inv.id, orderNumber: `WF-${n}`, status,
      customerName: "Customer", customerPhone: "9876543210", totalAmount: "20.00", itemCount: 1,
    }).returning();
    return {
      orderId: order!.id,
      invoiceId: inv.id,
      stock: async () => Number((await db().select().from(items).where(eq(items.id, item.id)))[0]!.stockQuantity),
      status: async () => (await db().select().from(storeOrders).where(eq(storeOrders.id, order!.id)))[0]!.status,
      lock: sql`SELECT 1 FROM store_orders WHERE id = ${order!.id} FOR UPDATE`,
    };
  }
  const pay = (invoiceId: string) =>
    caller().payment.create({ partyId: world.party1.id, amount: "20.00", mode: "other", invoiceId });

  it("cancelling an order whose invoice was already cancelled does not return its stock again", async () => {
    const o = await placeOrder();
    await caller().invoice.updateStatus({ id: o.invoiceId, status: "cancelled" });
    await caller().store.cancelOrder({ orderId: o.orderId });
    expect(await o.status()).toBe("cancelled");
    expect(await o.stock()).toBe(100);
  });

  it("an unpaid order still cancels, with its invoice and stock", async () => {
    const o = await placeOrder();
    await caller().store.cancelOrder({ orderId: o.orderId });
    expect((await invoice(o.invoiceId)).status).toBe("cancelled");
    expect(await o.stock()).toBe(100);
  });

  it("a paid order cannot be cancelled until its payment is removed", async () => {
    const o = await placeOrder();
    await pay(o.invoiceId);
    await expect(caller().store.cancelOrder({ orderId: o.orderId })).rejects.toThrow(/payment/i);
    expect(await o.status()).toBe("pending");
    expect((await invoice(o.invoiceId)).status).toBe("paid");
    expect(await o.stock()).toBe(98);
  });

  it("confirming a paid order keeps its invoice paid; an unpaid one becomes sent", async () => {
    const paid = await placeOrder();
    await pay(paid.invoiceId);
    await caller().store.confirmOrder({ orderId: paid.orderId });
    expect(await paid.status()).toBe("confirmed");
    expect((await invoice(paid.invoiceId)).status).toBe("paid");

    const unpaid = await placeOrder();
    await caller().store.confirmOrder({ orderId: unpaid.orderId });
    expect((await invoice(unpaid.invoiceId)).status).toBe("sent");
  });

  it("confirming does not bring a cancelled invoice back", async () => {
    const o = await placeOrder();
    await caller().invoice.updateStatus({ id: o.invoiceId, status: "cancelled" });
    await expect(caller().store.confirmOrder({ orderId: o.orderId })).rejects.toThrow(/cancelled/i);
    expect((await invoice(o.invoiceId)).status).toBe("cancelled");
  });

  it.each(["confirm", "deliver"] as const)("a %s overlapping a cancel does not revive the order", async (action) => {
    const o = await placeOrder(action === "confirm" ? "pending" : "confirmed");
    const [cancelled, other] = await overlapping(o.lock,
      () => caller().store.cancelOrder({ orderId: o.orderId }),
      () => action === "confirm"
        ? caller().store.confirmOrder({ orderId: o.orderId })
        : caller().store.updateOrderStatus({ orderId: o.orderId, status: "delivered" }));
    expect([cancelled!.status, other!.status]).toEqual(["fulfilled", "rejected"]);
    expect(await o.status()).toBe("cancelled");
    expect((await invoice(o.invoiceId)).status).toBe("cancelled");
    expect(await o.stock()).toBe(100);
  });
});

describe("recurring invoices", () => {
  const create = (over: Record<string, unknown> = {}) => caller().recurringInvoice.create({
    partyId: world.party1.id, name: `Template ${++n}`, type: "sale", frequency: "monthly",
    lineItems: [{ itemName: "Service", quantity: "1", unitPrice: "100", taxPercent: "18", discountPercent: "0" }],
    startDate: new Date(Date.now() - DAY).toISOString(),
    ...over,
  });
  const template = async (id: string) =>
    (await db().select().from(recurringInvoiceTemplates).where(eq(recurringInvoiceTemplates.id, id)))[0]!;
  const billed = async (id: string) => (await db().select().from(recurringInvoiceRuns)
    .where(and(eq(recurringInvoiceRuns.templateId, id), eq(recurringInvoiceRuns.status, "success")))).length;
  async function tickWhenDue(id: string) {
    await db().update(recurringInvoiceTemplates).set({ nextRunDate: new Date(Date.now() - 60_000) }).where(eq(recurringInvoiceTemplates.id, id));
    await processDueTemplates(db() as never);
  }
  const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();

  it("lowering the maximum to the runs already done bills no more", async () => {
    const t = await create({ maxRuns: 5 });
    await caller().recurringInvoice.runNow({ id: t.id });
    await caller().recurringInvoice.runNow({ id: t.id });
    await caller().recurringInvoice.update({ id: t.id, data: { maxRuns: 2 } });
    await expect(caller().recurringInvoice.runNow({ id: t.id })).rejects.toThrow(/maximum number of runs/);
    await tickWhenDue(t.id);
    expect(await billed(t.id)).toBe(2);
    expect((await template(t.id)).status).toBe("completed");
  });

  it("a schedule whose end date has passed closes without billing", async () => {
    const t = await create();
    await caller().recurringInvoice.update({ id: t.id, data: { endDate: ago(10) } });
    await tickWhenDue(t.id);
    expect(await billed(t.id)).toBe(0);
    expect((await template(t.id)).status).toBe("completed");
  });

  it("a paused schedule past its end date resumes only after the end date is moved", async () => {
    const t = await create();
    await caller().recurringInvoice.pause({ id: t.id });
    await caller().recurringInvoice.update({ id: t.id, data: { endDate: ago(10) } });
    await expect(caller().recurringInvoice.resume({ id: t.id })).rejects.toThrow(/end date/);
    await caller().recurringInvoice.update({ id: t.id, data: { endDate: new Date(Date.now() + 400 * DAY).toISOString() } });
    expect((await caller().recurringInvoice.resume({ id: t.id }))!.status).toBe("active");
  });

  it("a resume overlapping the final run does not reactivate the schedule", async () => {
    const t = await create({ maxRuns: 1 });
    await caller().recurringInvoice.pause({ id: t.id });
    const [ran, resumed] = await overlapping(
      sql`SELECT 1 FROM recurring_invoice_templates WHERE id = ${t.id} FOR UPDATE`,
      () => caller().recurringInvoice.runNow({ id: t.id }),
      () => caller().recurringInvoice.resume({ id: t.id }));
    expect([ran!.status, resumed!.status]).toEqual(["fulfilled", "rejected"]);
    expect((await template(t.id)).status).toBe("completed");
  });

  it("a recurring purchase records its input tax credit", async () => {
    const t = await create({ type: "purchase" });
    const { invoiceId } = await caller().recurringInvoice.runNow({ id: t.id });
    expect(await credit(invoiceId)).toMatchObject({ total: 18, status: "available" });
  });
});

async function credit(invoiceId: string) {
  const rows = await db().select().from(itcLedgerEntries).where(eq(itcLedgerEntries.invoiceId, invoiceId));
  expect(rows).toHaveLength(1);
  const e = rows[0]!;
  return { total: Number(e.cgst) + Number(e.sgst) + Number(e.igst), status: e.status, period: e.returnPeriod, entry: e };
}

describe("input tax credit of a purchase invoice", () => {
  const line = (unitPrice: string, taxPercent = "18") => [{ itemName: "Goods", quantity: "1", unitPrice, taxPercent }];
  const buy = (over: Record<string, unknown> = {}) => caller().invoice.create({
    partyId: world.party1.id, type: "purchase", invoiceDate: "2026-03-10T10:00:00.000Z", lineItems: line("1000"), ...over,
  } as never);

  it("follows an edit of the amounts and of the date", async () => {
    const i = await buy();
    expect(await credit(i.id)).toMatchObject({ total: 180, period: "2026-03" });
    await caller().invoice.update({ id: i.id, lineItems: line("500") });
    expect(await credit(i.id)).toMatchObject({ total: 90, period: "2026-03" });
    await caller().invoice.update({ id: i.id, invoiceDate: "2026-04-10T10:00:00.000Z" });
    expect(await credit(i.id)).toMatchObject({ total: 90, period: "2026-04" });
  });

  it("appears when GST is added by an edit, and a blocked entry stays blocked", async () => {
    const i = await buy({ lineItems: line("1000", "0") });
    await caller().invoice.update({ id: i.id, lineItems: line("1000") });
    expect(await credit(i.id)).toMatchObject({ total: 180, status: "available" });
    await caller().itc.markBlocked({ invoiceId: i.id, blockReason: "motor_vehicle" });
    await caller().invoice.update({ id: i.id, lineItems: line("500") });
    expect(await credit(i.id)).toMatchObject({ total: 90, status: "blocked" });
  });

  it.each(["block", "unblock"] as const)("a %s overlapping the invoice's cancel leaves the credit reversed", async (action) => {
    const i = await buy();
    if (action === "unblock") await caller().itc.markBlocked({ invoiceId: i.id, blockReason: "motor_vehicle" });
    const { entry } = await credit(i.id);
    const [cancelled, other] = await overlapping(
      sql`SELECT 1 FROM itc_ledger_entries WHERE id = ${entry.id} FOR UPDATE`,
      () => caller().invoice.updateStatus({ id: i.id, status: "cancelled" }),
      () => action === "block"
        ? caller().itc.markBlocked({ invoiceId: i.id, blockReason: "motor_vehicle" })
        : caller().itc.markEligible({ invoiceId: i.id }));
    expect([cancelled!.status, other!.status]).toEqual(["fulfilled", "rejected"]);
    expect((await credit(i.id)).status).toBe("reversed");
  });
});

describe("journals", () => {
  it("refuses an entry that is one paisa out, whatever its size", async () => {
    const accounts = await db().select().from(chartOfAccounts).where(eq(chartOfAccounts.businessId, world.business1.id)).limit(2);
    const book = (debit: string, credit: string) => caller().journal.create({
      entryDate: new Date().toISOString(),
      lines: [{ accountId: accounts[0]!.id, debit, credit: "0" }, { accountId: accounts[1]!.id, debit: "0", credit }],
    });
    for (const [debit, credit] of [["0.03", "0.02"], ["70000.01", "70000.00"], ["100.00", "100.01"]]) {
      await expect(book(debit!, credit!)).rejects.toThrow(/balanced/);
    }
    await expect(book("70000.01", "70000.01")).resolves.toBeDefined();
  });
});

describe("bank reconciliation and expenses", () => {
  const account = () => createBankAccount(db(), world.business1.id, { currentBalance: "1000.00", isDefault: false });
  const balance = async (id: string) => Number((await db().select().from(bankAccounts).where(eq(bankAccounts.id, id)))[0]!.currentBalance);
  const lineRow = async (id: string) => (await db().select().from(bankStatementLines).where(eq(bankStatementLines.id, id)))[0]!;
  async function statement(businessId: string, bankAccountId: string) {
    const [imp] = await db().insert(bankStatementImports).values({
      businessId, bankAccountId, fileName: "statement.csv", status: "review", totalLines: 2, unmatchedLines: 2, closingBalance: "777.00",
    }).returning();
    const lines = await db().insert(bankStatementLines).values([1, 2].map((lineNumber) => ({
      importId: imp!.id, businessId, lineNumber, transactionDate: new Date(), narration: "x", debit: "50.00", rawData: {},
    }))).returning();
    return { importId: imp!.id, l1: lines[0]!.id, l2: lines[1]!.id };
  }
  const payment = () => createPayment(db(), world.business1.id, world.party1.id, { amount: "50.00" });

  it("the summary does not open another business's statement", async () => {
    const mine = await account();
    const theirs = await createBankAccount(db(), world.business2.id, { isDefault: false });
    const s = await statement(world.business2.id, theirs.id);
    await expect(caller().bankRecon.summary({ bankAccountId: mine.id, importId: s.importId })).rejects.toThrow(/not found/i);
    const own = await statement(world.business1.id, mine.id);
    expect((await caller().bankRecon.summary({ bankAccountId: mine.id, importId: own.importId })).statementBalance).toBe("777.00");
  });

  it("a line cannot be matched to another business's payment or to one that does not exist", async () => {
    const s = await statement(world.business1.id, (await account()).id);
    const theirs = await createPayment(db(), world.business2.id, world.party2.id, { amount: "50.00" });
    for (const paymentId of [theirs.id, "00000000-0000-4000-8000-000000000000"]) {
      await expect(caller().bankRecon.manualMatch({ lineId: s.l1, paymentId })).rejects.toThrow(/not found/i);
    }
    expect((await lineRow(s.l1)).matchStatus).toBe("unmatched");
  });

  it("a payment matches one line at a time, also when two requests overlap", async () => {
    const s = await statement(world.business1.id, (await account()).id);
    const p = await payment();
    const match = (lineId: string) => caller().bankRecon.manualMatch({ lineId, paymentId: p.id });
    await match(s.l1);
    await expect(match(s.l2)).rejects.toThrow(/already matched/);
    await caller().bankRecon.unmatch({ lineId: s.l1 });
    await match(s.l2);

    const s2 = await statement(world.business1.id, (await account()).id);
    const p2 = await payment();
    const results = await overlapping(sql`SELECT 1 FROM payments WHERE id = ${p2.id} FOR UPDATE`,
      () => caller().bankRecon.manualMatch({ lineId: s2.l1, paymentId: p2.id }),
      () => caller().bankRecon.manualMatch({ lineId: s2.l2, paymentId: p2.id }));
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
  });

  it("importing another statement does not auto-match a payment that is already matched", async () => {
    const a = await account();
    await createPayment(db(), world.business1.id, world.party1.id, { amount: "4321.00", paymentDate: new Date("2026-04-05T06:00:00.000Z") });
    const importLine = async (narration: string) => {
      const csvContent = `Date,Description,Debit,Credit,Balance\n05/04/2026,${narration},,4321.00,9999.00\n05/04/2026,Other ${narration},,17.00,9999.00`;
      const up = await caller().bankRecon.uploadCSV({ bankAccountId: a.id, fileName: "s.csv", csvContent });
      await caller().bankRecon.confirmMapping({
        importId: up.importId, csvContent, columnMapping: { date: 0, narration: 1, debit: 2, credit: 3, balance: 4, dateFormat: "DD/MM/YYYY", skipRows: 1 },
      });
      const rows = await db().select().from(bankStatementLines).where(eq(bankStatementLines.importId, up.importId));
      return rows.find((r) => r.credit === "4321.00")!.matchStatus;
    };
    expect(await importLine("First transfer")).toBe("auto_matched");
    expect(await importLine("Second transfer")).toBe("unmatched");
  });

  it("deleting a payment puts its statement line back to unmatched", async () => {
    const s = await statement(world.business1.id, (await account()).id);
    const p = await payment();
    await caller().bankRecon.manualMatch({ lineId: s.l1, paymentId: p.id });
    await caller().payment.delete({ id: p.id });
    expect(await lineRow(s.l1)).toMatchObject({ matchStatus: "unmatched", matchedPaymentId: null });
    const [imp] = await db().select().from(bankStatementImports).where(eq(bankStatementImports.id, s.importId));
    expect(imp).toMatchObject({ matchedLines: 0, unmatchedLines: 2 });
  });

  it("two overlapping 'create expense' clicks book one expense, paid from the statement's account", async () => {
    const a = await account();
    const s = await statement(world.business1.id, a.id);
    const category = `Fees ${++n}`;
    const create = () => caller().bankRecon.createExpense({ lineId: s.l1, expense: { category, amount: "50.00", mode: "bank" } });
    const results = await overlapping(sql`SELECT 1 FROM bank_statement_lines WHERE id = ${s.l1} FOR UPDATE`, create, create);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
    const booked = await db().select().from(expenses).where(eq(expenses.category, category));
    expect(booked).toHaveLength(1);
    expect(await balance(a.id)).toBe(950);

    // editing it keeps the money in the account it was paid from
    await caller().expense.update({ id: booked[0]!.id, data: { amount: "60.00" } });
    expect(await balance(a.id)).toBe(940);

    // deleting it gives the money back and frees the line
    await caller().expense.delete({ id: booked[0]!.id });
    expect(await balance(a.id)).toBe(1000);
    expect((await lineRow(s.l1)).matchStatus).toBe("unmatched");
  });

  it("a deleted expense cannot be edited, so its money is not taken out again", async () => {
    const a = await account();
    const e = await caller().expense.create({ category: "Rent", amount: "50.00", mode: "bank", bankAccountId: a.id });
    await caller().expense.delete({ id: e.id });
    await expect(caller().expense.update({ id: e.id, data: { description: "edited" } })).rejects.toThrow(/not found/i);
    expect(await balance(a.id)).toBe(1000);
    expect(await db().select().from(bankTransactions).where(eq(bankTransactions.referenceId, e.id))).toHaveLength(0);
  });
});
