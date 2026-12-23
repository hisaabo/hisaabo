/**
 * The affected-records report: finds each kind of damage the fixed bugs left, stays
 * silent on a business that only used the app, and cannot write.
 * Real Postgres; the ordinary records are made through the real routers.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { eq, sql } from "drizzle-orm";
import {
  auditLog, bankStatementImports, bankStatementLines, bankTransactions, businesses, chartOfAccounts, invoiceItems,
  invoices, itcLedgerEntries, itcUtilizations, itemVariants, journalEntries, journalEntryLines, parties, paymentAllocations,
  recurringInvoiceRuns, recurringInvoiceTemplates, shipments, stockAdjustments, storeOrders,
} from "@hisaabo/db";
import {
  createTestWorld, createBankAccount, createExpense, createInvoiceWithItems, createItem, createParty, createPayment, createShipment,
  type TestWorld,
} from "../helpers/fixtures.js";
import { createTestCaller } from "../helpers/create-test-caller.js";
import { getTenantTestDb, truncateAllTables, closeTestDb } from "../helpers/test-db.js";
import { seedChartOfAccounts } from "../../lib/coa-seed.js";
import { CHECKS, findAffectedRecords, inReadOnlySnapshot } from "../../lib/affected-records.js";

const NOWHERE = "00000000-0000-4000-8000-000000000000";
let world: TestWorld;
let biz: string;
let party: string;
let n = 0;
const db = () => getTenantTestDb();
const report = (opts: Parameters<typeof findAffectedRecords>[1] = {}) => findAffectedRecords(db() as never, opts);
const caller = () => createTestCaller({
  userId: world.ramesh.id, email: world.ramesh.email, name: world.ramesh.name ?? null,
  tenantId: world.tenant1.id, businessId: biz,
});

beforeAll(async () => {
  world = await createTestWorld();
  biz = world.business1.id;
  party = world.party1.id;
  await seedChartOfAccounts(db(), biz);
});
afterAll(async () => { await truncateAllTables(); await closeTestDb(); });

// ── Building blocks for planted damage ──────────────────────────

const invoice = async (over: Partial<typeof invoices.$inferInsert> = {}, itemId?: string) =>
  (await createInvoiceWithItems(db(), biz, party, [{ itemId, itemName: "Box", quantity: "2", unitPrice: "50.00" }],
    { status: "sent", ...over })).invoice;
const purchase = (over: Partial<typeof invoices.$inferInsert> = {}) =>
  invoice({ type: "purchase", invoiceDate: new Date("2026-03-10T06:00:00Z"), taxAmount: "18.00", totalAmount: "118.00", ...over });
const allocate = (paymentId: string, invoiceId: string, amount: string) =>
  db().insert(paymentAllocations).values({ paymentId, invoiceId, amount });
const account = (over = {}) => createBankAccount(db(), biz, { isDefault: false, ...over });
async function bankEntry(bankAccountId: string, over: Partial<typeof bankTransactions.$inferInsert> = {}) {
  const [row] = await db().insert(bankTransactions).values({ businessId: biz, bankAccountId, type: "deposit", amount: "50.00", ...over }).returning();
  return row!.id;
}
async function order(status: "confirmed" | "cancelled", invoiceId: string, cancelledAt?: Date) {
  const [row] = await db().insert(storeOrders).values({
    businessId: biz, invoiceId, orderNumber: `AR-${++n}`, status, cancelledAt, customerName: "Secret Customer", customerPhone: "9876543210",
  }).returning();
  return row!.id;
}
async function statementLine(over: Partial<typeof bankStatementLines.$inferInsert>) {
  const [imp] = await db().insert(bankStatementImports).values({ businessId: biz, bankAccountId: (await account()).id, fileName: "s.csv" }).returning();
  const [line] = await db().insert(bankStatementLines).values({
    importId: imp!.id, businessId: biz, lineNumber: 1, transactionDate: new Date(), debit: "50.00", rawData: {}, matchStatus: "manual_matched", ...over,
  }).returning();
  return line!.id;
}
async function credit(invoiceId: string, over: Partial<typeof itcLedgerEntries.$inferInsert> = {}) {
  const [row] = await db().insert(itcLedgerEntries).values({
    businessId: biz, invoiceId, returnPeriod: "2026-03", status: "available", cgst: "9.00", sgst: "9.00", ...over,
  }).returning();
  return row!.id;
}
async function schedule(over: Partial<typeof recurringInvoiceTemplates.$inferInsert> = {}) {
  const [row] = await db().insert(recurringInvoiceTemplates).values({
    businessId: biz, partyId: party, name: `T${++n}`, type: "sale", frequency: "monthly", lineItems: [],
    startDate: new Date("2026-01-01T06:00:00Z"), nextRunDate: new Date("2026-06-01T06:00:00Z"), status: "completed", ...over,
  }).returning();
  return row!.id;
}
const run = (templateId: string, invoiceId: string, scheduledFor: string) =>
  db().insert(recurringInvoiceRuns).values({ templateId, businessId: biz, invoiceId, status: "success", scheduledFor: new Date(scheduledFor) });

/** One case per kind of damage: plants it and returns the ids the check must list. */
const DAMAGE: Record<string, Array<() => Promise<string[]>>> = {
  "deleted-payment-still-booked": [
    async () => {
      const p = await createPayment(db(), biz, party, { amount: "50.00", deletedAt: new Date() });
      await allocate(p.id, (await invoice()).id, "50.00");
      return [p.id];
    },
    async () => {
      const p = await createPayment(db(), biz, party, { amount: "50.00", deletedAt: new Date() });
      await bankEntry((await account()).id, { referenceType: "payment", referenceId: p.id });
      return [p.id];
    },
  ],
  "payment-in-bank-twice": [async () => {
    const p = await createPayment(db(), biz, party, { amount: "50.00" });
    for (const a of [await account(), await account()]) await bankEntry(a.id, { referenceType: "payment", referenceId: p.id });
    return [p.id];
  }],
  "payment-without-bank-entry": [async () => [(await createPayment(db(), biz, party, { bankAccountId: (await account()).id })).id]],
  "bank-balance": [async () => {
    const a = await account({ openingBalance: "100.00", currentBalance: "250.00" });
    await bankEntry(a.id);
    return [a.id];
  }],
  "invoice-paid-amount": [async () => {
    const i = await invoice({ amountPaid: "20.00", status: "partial" });
    await allocate((await createPayment(db(), biz, party, { amount: "50.00" })).id, i.id, "50.00");
    return [i.id];
  }],
  "invoice-overpaid": [async () => [(await invoice({ amountPaid: "100.01", status: "paid" })).id]],
  "invoice-total": [async () => [(await invoice({ roundOff: "0.50" })).id]],
  "invoice-status": [
    async () => [(await invoice({ amountPaid: "100.00", status: "sent" })).id],
    async () => [(await invoice({ amountPaid: "40.00", status: "paid" })).id],
  ],
  "payment-party": [async () => {
    const other = await createParty(db(), biz, { name: "Other" });
    const p = await createPayment(db(), biz, other.id, { amount: "50.00" });
    await allocate(p.id, (await invoice()).id, "50.00");
    return [p.id];
  }],
  "cancelled-invoice-with-payments": [async () => {
    const i = await invoice({ status: "cancelled", amountPaid: "50.00" });
    await allocate((await createPayment(db(), biz, party, { amount: "50.00" })).id, i.id, "50.00");
    return [i.id];
  }],
  "cancelled-order-live-invoice": [async () => [await order("cancelled", (await invoice()).id)]],
  "live-order-cancelled-invoice": [async () => [await order("confirmed", (await invoice({ status: "cancelled" })).id)]],
  "stock-returned-twice": [async () => {
    const i = await invoice({ status: "cancelled" }, world.item1.id);
    await db().insert(auditLog).values({
      businessId: biz, userId: world.ramesh.id, action: "invoice.updateStatus", entityType: "invoice", entityId: i.id,
      metadata: JSON.stringify({ invoiceNumber: i.invoiceNumber, fromStatus: "sent", toStatus: "cancelled" }), createdAt: new Date("2026-05-01T06:00:00Z"),
    });
    return [await order("cancelled", i.id, new Date("2026-05-02T06:00:00Z"))];
  }],
  "deleted-expense-still-withdrawn": [async () => {
    const e = await createExpense(db(), biz, { deletedAt: new Date() });
    await bankEntry((await account()).id, { type: "withdrawal", referenceType: "expense", referenceId: e.id });
    return [e.id];
  }],
  "expense-withdrawn-twice": [async () => {
    const e = await createExpense(db(), biz);
    for (let i = 0; i < 2; i++) await bankEntry((await account()).id, { type: "withdrawal", referenceType: "expense", referenceId: e.id });
    return [e.id];
  }],
  "expense-other-account": [async () => {
    const e = await createExpense(db(), biz, { bankAccountId: (await account()).id });
    await bankEntry((await account()).id, { type: "withdrawal", referenceType: "expense", referenceId: e.id });
    return [e.id];
  }],
  "statement-expense-not-withdrawn": [async () => {
    const e = await createExpense(db(), biz);
    await statementLine({ matchStatus: "created", matchedExpenseId: e.id });
    return [e.id];
  }],
  "statement-expense-duplicate": [async () => {
    const same = { category: `Fees ${++n}`, expenseDate: new Date("2026-05-01T06:00:00Z") };
    const kept = await createExpense(db(), biz, same);
    const copy = await createExpense(db(), biz, same);
    await statementLine({ matchStatus: "created", matchedExpenseId: kept.id });
    return [copy.id];
  }],
  "statement-match-gone": [
    async () => [await statementLine({ matchedPaymentId: (await createPayment(db(), biz, party, { deletedAt: new Date() })).id })],
    async () => [await statementLine({ matchedExpenseId: (await createExpense(db(), world.business2.id)).id })],
    async () => [await statementLine({ matchedBankTransactionId: NOWHERE })],
  ],
  "statement-match-shared": [async () => {
    const p = await createPayment(db(), biz, party);
    await statementLine({ matchedPaymentId: p.id });
    await statementLine({ matchedPaymentId: p.id });
    return [p.id];
  }],
  "itc-differs-from-invoice": [
    async () => [await credit((await purchase()).id, { cgst: "8.99" })],
    async () => [await credit((await purchase()).id, { returnPeriod: "2026-04" })],
    // 31 March 20:00 UTC is already 1 April in India, so a March entry is wrong.
    async () => [await credit((await purchase({ invoiceDate: new Date("2026-03-31T20:00:00Z") })).id)],
  ],
  "itc-missing": [async () => [(await purchase()).id], async () => [(await purchase({ source: "recurring" })).id]],
  "itc-of-cancelled-invoice": [async () => [await credit((await purchase({ status: "cancelled" })).id, { status: "blocked" })]],
  "itc-overused": [async () => {
    const [u] = await db().insert(itcUtilizations).values({ businessId: biz, returnPeriod: "2019-01", cgstUtilized: "1.00" }).returning();
    return [u!.id];
  }],
  "journal-unbalanced": [async () => {
    const [a] = await db().select().from(chartOfAccounts).where(eq(chartOfAccounts.businessId, biz)).limit(1);
    const [j] = await db().insert(journalEntries).values({ businessId: biz, entryNumber: `JX-${++n}`, entryDate: new Date() }).returning();
    await db().insert(journalEntryLines).values([
      { journalEntryId: j!.id, accountId: a!.id, debit: "70000.01" }, { journalEntryId: j!.id, accountId: a!.id, credit: "70000.00" },
    ]);
    return [j!.id];
  }],
  "recurring-over-limit": [async () => {
    const t = await schedule({ maxRuns: 1 });
    await run(t, (await invoice()).id, "2026-01-01T06:00:00Z");
    await run(t, (await invoice()).id, "2026-02-01T06:00:00Z");
    return [t];
  }],
  "recurring-after-end": [async () => {
    const i = await invoice();
    await run(await schedule({ endDate: new Date("2026-02-01T06:00:00Z") }), i.id, "2026-02-02T06:00:00Z");
    return [i.id];
  }],
  "cross-business-reference": [
    async () => [(await createShipment(db(), biz, { partyId: world.party2.id })).id],
    async () => {
      const theirs = await createInvoiceWithItems(db(), world.business2.id, world.party2.id, [{ itemName: "x", quantity: "1", unitPrice: "1" }]);
      return [(await invoice({ documentType: "credit_note", referenceDocumentId: theirs.invoice.id })).id];
    },
    async () => {
      const [v] = await db().insert(itemVariants).values({ itemId: world.item2.id, attributeValues: { Colour: "Red" } }).returning();
      const i = await invoice();
      const [li] = await db().update(invoiceItems).set({ variantId: v!.id }).where(eq(invoiceItems.invoiceId, i.id)).returning();
      const [s] = await db().insert(stockAdjustments).values({
        businessId: biz, itemId: world.item1.id, variantId: v!.id, quantity: "1", previousStock: "0", newStock: "1",
      }).returning();
      const t = await schedule({ lineItems: [
        { itemName: "x", quantity: "1", unitPrice: "1", taxPercent: "0", discountPercent: "0", itemId: "not-an-id", variantId: v!.id },
      ] });
      return [li!.id, s!.id, t];
    },
  ],
  "bank-entry-reference": [
    async () => [await bankEntry((await account()).id, { referenceType: "payment", referenceId: NOWHERE })],
    async () => [await bankEntry((await account()).id, {
      referenceType: "expense", referenceId: (await createExpense(db(), world.business2.id)).id,
    })],
  ],
};

describe("a business that only used the app", () => {
  it("raises nothing", async () => {
    const api = caller();
    const goods = await createItem(db(), biz, { name: "Widget", stockQuantity: "100.000" });
    const line = (unitPrice: string, taxPercent = "18") => [{ itemId: goods.id, itemName: "Widget", quantity: "1", unitPrice, taxPercent }];
    const bill = (over: Record<string, unknown> = {}) =>
      api.invoice.create({ partyId: party, type: "sale", lineItems: line("1000"), ...over } as never);
    const bank = await api.bankAccount.create({ accountName: "Main", accountType: "current", openingBalance: "5000", isDefault: true });
    const second = await api.bankAccount.create({ accountName: "Second", accountType: "savings", openingBalance: "0" });

    // Sales: totals, edits, shipping, payments of every shape
    const sale = await bill({ invoiceDiscount: "33.33", charges: [{ label: "Packing", amount: "12.50" }], roundOff: "0.17" });
    await api.invoice.update({ id: sale.id, roundOff: "-0.33" });
    const pay = await api.payment.create({ partyId: party, amount: "500", mode: "bank", invoiceId: sale.id, bankAccountId: bank.id });
    await api.payment.update({ id: pay.id, amount: "600", bankAccountId: second.id });
    const other = await bill({ invoiceDate: "2026-05-05T10:00:00.000Z" });
    await api.payment.create({ partyId: party, amount: "300", mode: "cash", allocations: [
      { invoiceId: sale.id, amount: "100" }, { invoiceId: other.id, amount: "150" },
    ] });
    const gone = await api.payment.create({ partyId: party, amount: "80", mode: "bank", invoiceId: other.id, bankAccountId: bank.id });
    await api.payment.delete({ id: gone.id });
    await api.payment.create({ partyId: party, amount: "1180", mode: "cash", invoiceId: (await bill()).id });
    const advance = await api.payment.create({ partyId: party, amount: "70", mode: "cash" });
    await api.payment.assignAccount({ paymentIds: [advance.id], bankAccountId: bank.id } as never);
    await api.shipment.create({ invoiceId: other.id, partyId: party, cost: "45.00", carrier: "Self" } as never);
    const cancelled = await bill();
    await api.invoice.updateStatus({ id: cancelled.id, status: "cancelled" });
    await api.invoice.delete({ id: (await bill()).id });

    // An imported payment has no allocation row, and an imported purchase no credit
    const imported = await invoice({ source: "csv", amountPaid: "100.00", status: "paid" });
    await createPayment(db(), biz, party, { amount: "100.00", invoiceId: imported.id, source: "csv" });
    await purchase({ source: "csv" });

    // Purchases and credit
    const bought = await bill({ type: "purchase", invoiceDate: "2026-03-31T20:00:00.000Z" });
    await api.invoice.update({ id: bought.id, lineItems: line("333.33") } as never);
    const blocked = await bill({ type: "purchase" });
    await api.itc.markBlocked({ invoiceId: blocked.id, blockReason: "motor_vehicle" });
    const undone = await bill({ type: "purchase" });
    await api.invoice.updateStatus({ id: undone.id, status: "cancelled" });
    await api.itc.recordUtilization({
      returnPeriod: "2026-04", cgstUtilized: "10", sgstUtilized: "10", igstUtilizedAgainstCgst: "0", igstUtilizedAgainstSgst: "0", igstUtilizedAgainstIgst: "0",
    });
    const t = await api.recurringInvoice.create({
      partyId: party, name: "Rent", type: "purchase", frequency: "monthly", maxRuns: 2, startDate: new Date().toISOString(),
      lineItems: [{ itemName: "Rent", quantity: "1", unitPrice: "100", taxPercent: "18", discountPercent: "0" }],
    });
    await api.recurringInvoice.runNow({ id: t.id });
    await api.recurringInvoice.runNow({ id: t.id });

    // Expenses, hand-entered bank entries, a transfer, a reconciled statement
    const e = await api.expense.create({ category: "Fuel", amount: "40", mode: "bank" });
    await api.expense.update({ id: e.id, data: { amount: "45" } });
    await api.expense.delete({ id: (await api.expense.create({ category: "Tea", amount: "5", mode: "bank" })).id });
    for (const type of ["deposit", "withdrawal", "transfer"] as const) await api.bankAccount.addTransaction({ bankAccountId: second.id, type, amount: "9" });
    await api.bankAccount.transfer({ fromAccountId: bank.id, toAccountId: second.id, amount: "100" });
    await api.bankRecon.createExpense({
      lineId: await statementLine({ matchStatus: "unmatched" }), expense: { category: "Fees", amount: "50.00", mode: "bank" },
    });
    await api.bankRecon.manualMatch({ lineId: await statementLine({ matchStatus: "unmatched" }), paymentId: pay.id });

    // A store order cancelled together with its invoice
    await api.store.cancelOrder({ orderId: await order("confirmed", (await invoice({ status: "unfulfilled" }, goods.id)).id) } as never);

    const results = await report();
    expect(results.map((r) => r.id)).toEqual(CHECKS.map((c) => c.id));
    expect(results.filter((r) => r.error || r.total > 0)).toEqual([]);
  });
});

describe("damage left by the fixed bugs", () => {
  it("has a planted case for every check", () => {
    expect(Object.keys(DAMAGE).sort()).toEqual(CHECKS.map((c) => c.id).sort());
  });

  it.each(CHECKS.map((c) => c.id))("%s is found", async (id) => {
    for (const plant of DAMAGE[id]!) {
      const before = (await report()).find((r) => r.id === id)!;
      const planted = await plant();
      const after = (await report()).find((r) => r.id === id)!;
      const known = new Set(before.records.map((r) => r.recordId));
      expect(after.error).toBeUndefined();
      expect(after.records.map((r) => r.recordId).filter((r) => !known.has(r)).sort()).toEqual([...planted].sort());
      expect(after.records.every((r) => r.businessId === biz)).toBe(true);
    }
  });

  it("purchases of a composition-scheme business need no credit", async () => {
    const [z] = await db().insert(businesses).values({ name: "Small", gstRegistrationType: "composition", createdByUserId: world.ramesh.id } as never).returning();
    const [p] = await db().insert(parties).values({ businessId: z!.id, name: "Supplier", type: "supplier" }).returning();
    await createInvoiceWithItems(db(), z!.id, p!.id, [{ itemName: "x", quantity: "1", unitPrice: "100", taxPercent: "18" }], { type: "purchase" });
    expect((await report({ businessId: z!.id })).filter((r) => r.total > 0)).toEqual([]);
  });

  it("the limit shortens the list, never the count, and a business filter leaves the others out", async () => {
    const all = (await report()).find((r) => r.id === "cross-business-reference")!;
    const short = (await report({ limit: 1 })).find((r) => r.id === "cross-business-reference")!;
    expect(all.total).toBe(all.records.length);
    expect([short.total, short.records.length]).toEqual([all.total, 1]);
    expect((await report({ businessId: world.business2.id })).filter((r) => r.total > 0)).toEqual([]);
  });

  it("does not print the names or phone numbers of customers", async () => {
    const text = JSON.stringify(await report());
    for (const secret of ["Secret Customer", "9876543210", world.party1.name, world.party2.name]) expect(text).not.toContain(secret);
  });
});

describe("read-only", () => {
  it("Postgres refuses a write inside the report's transaction", async () => {
    await expect(inReadOnlySnapshot(db() as never, (tx) => tx.execute(sql`UPDATE invoices SET notes = 'x'`)))
      .rejects.toMatchObject({ cause: { code: "25006" } });
    await expect(inReadOnlySnapshot(db() as never, (tx) => tx.transaction((sp) => sp.delete(shipments))))
      .rejects.toMatchObject({ cause: { code: "25006" } });
  });

  it("the command prints clean CSV and changes no row", { timeout: 60_000 }, async () => {
    await db().update(invoices).set({ invoiceNumber: '=1+"1"' }).where(eq(invoices.id, (await invoice({ roundOff: "0.50" })).id));
    // xmin changes on every write to a row, so this notices even an update to the same values.
    const fingerprint = async () => {
      const tables = await db().execute<{ t: string }>(sql`SELECT quote_ident(tablename) AS t FROM pg_tables WHERE schemaname = 'public' ORDER BY 1`);
      const parts = tables.map(({ t }) => `SELECT '${t}' AS t, count(*)::int AS n, md5(COALESCE(string_agg(x.xmin::text || x::text, '|' ORDER BY x::text), '')) AS h FROM ${t} x`);
      // Ordered: Postgres may run the parts in parallel and return them in any order.
      return [...await db().execute(sql.raw(`${parts.join(" UNION ALL ")} ORDER BY t`))];
    };
    const before = await fingerprint();
    const { code, stdout, stderr } = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
      execFile(process.execPath, ["--import", "tsx", "src/bin/affected-records.ts", "--csv"],
        { cwd: fileURLToPath(new URL("../../..", import.meta.url)), env: process.env, maxBuffer: 1 << 26 },
        (err, out, errOut) => resolve({ code: err ? Number(err.code) : 0, stdout: out, stderr: errOut }));
    });
    expect(code, stderr).toBe(0);
    expect(stderr).not.toContain("INCOMPLETE");
    const [header, ...rows] = stdout.trimEnd().split("\n");
    expect(header).toBe("organisation,business_id,confidence,check,record_type,record_no,record_id,detail");
    expect(rows).toHaveLength((await report()).reduce((sum, r) => sum + r.total, 0));
    expect(rows.every((r) => r.startsWith('"self-hosted","'))).toBe(true);
    expect(stdout).toContain(`"'=1+""1"""`);
    expect(await fingerprint()).toEqual(before);
  });
});
