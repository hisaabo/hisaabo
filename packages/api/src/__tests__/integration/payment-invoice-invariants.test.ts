/**
 * Regression tests for payment / invoice states that once broke the books.
 * Each was found as a model-checker counterexample and replayed here:
 *
 *  - a payment's effects are booked once and reversed once, also when requests
 *    for the same payment overlap;
 *  - an invoice's total, amount paid, status and party stay consistent however
 *    the total changes.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { eq, sql, type SQL } from "drizzle-orm";
import { invoices, payments, bankAccounts, bankTransactions, paymentAllocations } from "@hisaabo/db";
import { createTestWorld, createInvoiceWithItems, createBankAccount, createParty, type TestWorld } from "../helpers/fixtures.js";
import { createTestCaller } from "../helpers/create-test-caller.js";
import { getTenantTestDb, truncateAllTables, closeTestDb } from "../helpers/test-db.js";

let world: TestWorld;

beforeAll(async () => {
  world = await createTestWorld();
});

afterAll(async () => {
  await truncateAllTables();
  await closeTestDb();
});

function caller() {
  return createTestCaller({
    userId: world.ramesh.id,
    email: world.ramesh.email,
    name: world.ramesh.name ?? null,
    tenantId: world.tenant1.id,
    businessId: world.business1.id,
  });
}

async function sentInvoice(price = "1000") {
  const { invoice } = await createInvoiceWithItems(getTenantTestDb(), world.business1.id, world.party1.id,
    [{ quantity: "1", unitPrice: price }], { type: "sale", status: "sent" });
  return invoice;
}

const newAccount = () =>
  createBankAccount(getTenantTestDb(), world.business1.id, { currentBalance: "0.00", isDefault: false });

const pay = (amount: string, extra: { invoiceId?: string; bankAccountId?: string } = {}) =>
  caller().payment.create({ partyId: world.party1.id, amount, mode: "cash", ...extra });

async function getInvoice(id: string) {
  const [row] = await getTenantTestDb().select().from(invoices).where(eq(invoices.id, id));
  return row!;
}

async function balanceOf(accountId: string) {
  const [row] = await getTenantTestDb().select({ b: bankAccounts.currentBalance }).from(bankAccounts).where(eq(bankAccounts.id, accountId));
  return row!.b;
}

/**
 * Run requests so that they really overlap: hold a row lock while they start,
 * wait until Postgres reports every one of them blocked, then release it.
 */
async function overlapping(rowLock: SQL, requests: Array<() => Promise<unknown>>) {
  let running: Array<Promise<unknown>> = [];
  await getTenantTestDb().transaction(async (tx) => {
    await tx.execute(rowLock);
    running = requests.map((start) => start());
    for (const p of running) p.catch(() => {}); // reported through allSettled below
    await expect.poll(async () => {
      const [row] = await getTenantTestDb().execute<{ n: number }>(sql`
        SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`);
      return row!.n;
    }, { timeout: 10_000, interval: 20 }).toBe(requests.length);
  });
  return Promise.allSettled(running);
}

const lockPayment = (id: string) => sql`SELECT 1 FROM payments WHERE id = ${id} FOR UPDATE`;
const lockInvoice = (id: string) => sql`SELECT 1 FROM invoices WHERE id = ${id} FOR UPDATE`;

describe("a payment is booked once and reversed once", () => {
  it("refuses to edit a deleted payment", async () => {
    const invoice = await sentInvoice();
    const account = await newAccount();
    const p = await pay("300.00", { invoiceId: invoice.id, bankAccountId: account.id });
    await caller().payment.delete({ id: p.id });

    await expect(caller().payment.update({ id: p.id, notes: "typo" })).rejects.toMatchObject({ code: "NOT_FOUND" });

    expect(await balanceOf(account.id)).toBe("0.00");
    expect(await getInvoice(invoice.id)).toMatchObject({ amountPaid: "0.00", status: "sent" });
    const allocations = await getTenantTestDb().select().from(paymentAllocations).where(eq(paymentAllocations.paymentId, p.id));
    expect(allocations).toHaveLength(0);
  });

  it("reverses the invoice once when the same payment is deleted twice at once", async () => {
    const invoice = await sentInvoice();
    const p = await pay("300.00", { invoiceId: invoice.id });
    await pay("400.00", { invoiceId: invoice.id });

    const results = await overlapping(lockInvoice(invoice.id), [
      () => caller().payment.delete({ id: p.id }),
      () => caller().payment.delete({ id: p.id }),
    ]);

    expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
    expect((await getInvoice(invoice.id)).amountPaid).toBe("400.00");
  });

  it("deposits a payment into one account when two assignments overlap", async () => {
    const [a, b] = [await newAccount(), await newAccount()];
    const p = await pay("500.00");

    const results = await overlapping(lockPayment(p.id), [
      () => caller().payment.assignAccount({ paymentIds: [p.id], bankAccountId: a.id }),
      () => caller().payment.assignAccount({ paymentIds: [p.id], bankAccountId: b.id }),
    ]);

    expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
    const [row] = await getTenantTestDb().select().from(payments).where(eq(payments.id, p.id));
    const other = row!.bankAccountId === a.id ? b : a;
    expect(await balanceOf(row!.bankAccountId!)).toBe("500.00");
    expect(await balanceOf(other.id)).toBe("0.00");
  });

  it("leaves nothing in the bank when an assignment and a delete overlap", async () => {
    const account = await newAccount();
    const p = await pay("500.00");

    const results = await overlapping(lockPayment(p.id), [
      () => caller().payment.assignAccount({ paymentIds: [p.id], bankAccountId: account.id }),
      () => caller().payment.delete({ id: p.id }),
    ]);

    expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
    expect(await balanceOf(account.id)).toBe("0.00");
    const txns = await getTenantTestDb().select().from(bankTransactions).where(eq(bankTransactions.referenceId, p.id));
    expect(txns).toHaveLength(0);
  });
});

describe("an invoice's total, amount paid, status and party stay consistent", () => {
  async function shippedAndPaid(paid: string) {
    const invoice = await sentInvoice();
    const shipment = await caller().shipment.create({ invoiceId: invoice.id, partyId: world.party1.id, mode: "courier", cost: "200.00" });
    await pay(paid, { invoiceId: invoice.id });
    return { invoice, shipment };
  }

  it("refuses to lower or remove shipping below the amount paid", async () => {
    const { invoice, shipment } = await shippedAndPaid("1100.00");
    const refused = { code: "BAD_REQUEST", message: "Invoice total cannot be less than the amount already paid" };

    await expect(caller().shipment.update({ id: shipment.id, cost: "50.00" })).rejects.toMatchObject(refused);
    await expect(caller().shipment.update({ id: shipment.id, cost: "0" })).rejects.toMatchObject(refused);
    await expect(caller().shipment.delete({ id: shipment.id })).rejects.toMatchObject(refused);

    expect(await getInvoice(invoice.id)).toMatchObject({ totalAmount: "1200.00", amountPaid: "1100.00", status: "partial" });
  });

  it("marks the invoice paid when removing shipping leaves nothing due", async () => {
    const { invoice, shipment } = await shippedAndPaid("1000.00");
    await caller().shipment.delete({ id: shipment.id });
    expect(await getInvoice(invoice.id)).toMatchObject({ totalAmount: "1000.00", amountPaid: "1000.00", status: "paid" });
  });

  it("refuses to change the party once a payment is allocated", async () => {
    const other = await createParty(getTenantTestDb(), world.business1.id, { name: "Other Customer" });
    const paid = await sentInvoice();
    await pay("600.00", { invoiceId: paid.id });

    await expect(caller().invoice.update({ id: paid.id, partyId: other.id })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    // The web and mobile editors always send the party back: the same one is not a change.
    await expect(caller().invoice.update({ id: paid.id, partyId: world.party1.id, notes: "ok" })).resolves.toMatchObject({ notes: "ok" });

    const unpaid = await sentInvoice();
    await expect(caller().invoice.update({ id: unpaid.id, partyId: other.id })).resolves.toMatchObject({ partyId: other.id });
  });

  it("moves the total when only round-off, charges or discount change", async () => {
    const invoice = await sentInvoice("1000.40");
    const update = (data: object) => caller().invoice.update({ id: invoice.id, ...data });

    expect(await update({ roundOff: "0.60" })).toMatchObject({ roundOff: "0.60", totalAmount: "1001.00" });
    expect(await update({ roundOff: "0.60" })).toMatchObject({ totalAmount: "1001.00" });
    expect(await update({ charges: [{ label: "Packing", amount: "50.00" }] })).toMatchObject({ additionalCharges: "50.00", totalAmount: "1051.00" });
    expect(await update({ charges: [] })).toMatchObject({ totalAmount: "1001.00" });
    expect(await update({ invoiceDiscount: "101.00" })).toMatchObject({ discountAmount: "101.00", totalAmount: "900.00" });
    expect(await update({ invoiceDiscount: "10", invoiceDiscountType: "percent" })).toMatchObject({ discountAmount: "100.04", totalAmount: "900.96" });
    expect(await update({ notes: "only notes" })).toMatchObject({ totalAmount: "900.96", status: "sent" });

    await expect(update({ invoiceDiscount: "5000.00" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await pay("900.00", { invoiceId: invoice.id });
    await expect(update({ invoiceDiscount: "200.00" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("marks the invoice paid when its lines are reduced to exactly the amount paid", async () => {
    const invoice = await sentInvoice();
    await pay("600.00", { invoiceId: invoice.id });
    const lines = (unitPrice: string) => [{ itemName: "Service", quantity: "1", unitPrice, taxPercent: "0" }];

    await expect(caller().invoice.update({ id: invoice.id, lineItems: lines("800.00") })).resolves.toMatchObject({ status: "partial" });
    await expect(caller().invoice.update({ id: invoice.id, lineItems: lines("600.00") })).resolves.toMatchObject({ status: "paid", totalAmount: "600.00" });
  });
});
