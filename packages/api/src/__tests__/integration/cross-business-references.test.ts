/**
 * Regression tests for cross-business and cross-organisation access through ids that
 * a request stores or acts on. business1 (ramesh, tenant1) is the caller; business2
 * (kiran, tenant2) shares its database and must never be read or changed.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { eq } from "drizzle-orm";
import {
  bankAccounts, bankTransactions, invoices, itemVariants, recurringInvoiceTemplates, shipments, tenantMembers, stockAdjustments,
} from "@hisaabo/db";
import {
  createTestWorld, createItem, createParty, createInvoiceWithItems, createBankAccount, type TestWorld,
} from "../helpers/fixtures.js";
import { createTestCaller } from "../helpers/create-test-caller.js";
import { createTestContext } from "../helpers/test-context.js";
import { getControlDb, getTenantTestDb, truncateAllTables, closeTestDb } from "../helpers/test-db.js";
import { createCallerFactory } from "../../trpc.js";
import { appRouter } from "../../router.js";

let world: TestWorld;
let mine: ReturnType<typeof createTestCaller>;
let theirs: ReturnType<typeof createTestCaller>;
let foreignVariantId: string;
let foreignInvoiceId: string;
const db = () => getTenantTestDb();
const NOT_OURS = /not found|do not belong|no longer belong/i;

beforeAll(async () => {
  world = await createTestWorld();
  mine = createTestCaller({
    userId: world.ramesh.id, email: world.ramesh.email, name: world.ramesh.name, tenantId: world.tenant1.id, businessId: world.business1.id,
  });
  theirs = createTestCaller({
    userId: world.kiran.id, email: world.kiran.email, name: world.kiran.name, tenantId: world.tenant2.id, businessId: world.business2.id,
  });
  const [variant] = await db().insert(itemVariants)
    .values({ itemId: world.item2.id, attributeValues: { Size: "M" }, stockQuantity: "50.000" }).returning();
  foreignVariantId = variant!.id;
  const { invoice } = await createInvoiceWithItems(db(), world.business2.id, world.party2.id,
    [{ itemName: "Secret", quantity: "1", unitPrice: "10.00" }], { invoiceNumber: "THEIRS-777" });
  foreignInvoiceId = invoice.id;
});
afterAll(async () => { await truncateAllTables(); await closeTestDb(); });

const line = (over: Record<string, unknown> = {}) => ({ itemName: "Line", quantity: "5", unitPrice: "10", taxPercent: "0", discountPercent: "0", ...over });
const foreignStock = async () => (await db().select().from(itemVariants).where(eq(itemVariants.id, foreignVariantId)))[0]!.stockQuantity;

describe("items and variants on document lines", () => {
  const template = (lineItems: unknown[]) => ({
    partyId: world.party1.id, name: "T", type: "sale", frequency: "monthly", lineItems, startDate: new Date().toISOString(),
  }) as never;

  it("a recurring template refuses another business's item or variant, on create and update", async () => {
    await expect(mine.recurringInvoice.create(template([line({ variantId: foreignVariantId })]))).rejects.toThrow(NOT_OURS);
    await expect(mine.recurringInvoice.create(template([line({ itemId: world.item2.id })]))).rejects.toThrow(NOT_OURS);
    const t = await mine.recurringInvoice.create(template([line()]));
    await expect(mine.recurringInvoice.update({ id: t!.id, data: { lineItems: [line({ variantId: foreignVariantId })] } })).rejects.toThrow(NOT_OURS);
  });

  it("a template already saved with a foreign variant cannot move its stock", async () => {
    const t = await mine.recurringInvoice.create(template([line()]));
    await db().update(recurringInvoiceTemplates).set({ lineItems: [line({ variantId: foreignVariantId })] as never }).where(eq(recurringInvoiceTemplates.id, t!.id));
    await expect(mine.recurringInvoice.runNow({ id: t!.id })).rejects.toThrow(NOT_OURS);
    expect(await foreignStock()).toBe("50.000");
  });

  it("invoices and other documents refuse a foreign variant", async () => {
    const lineItems = [line({ variantId: foreignVariantId })];
    await expect(mine.invoice.create({ partyId: world.party1.id, type: "sale", lineItems })).rejects.toThrow(NOT_OURS);
    await expect(mine.quotation.create({ partyId: world.party1.id, type: "sale", lineItems } as never)).rejects.toThrow(NOT_OURS);
    expect(await foreignStock()).toBe("50.000");
  });

  it("a stock adjustment refuses a variant of a different item", async () => {
    const item = await createItem(db(), world.business1.id, { name: "Shirt" });
    const [variant] = await db().insert(itemVariants).values({ itemId: item.id, attributeValues: { Size: "L" }, stockQuantity: "5.000" }).returning();
    await expect(mine.item.adjustStock({ itemId: world.item2.id, variantId: variant!.id, quantity: "1" })).rejects.toThrow(NOT_OURS);
    await mine.item.adjustStock({ itemId: item.id, variantId: variant!.id, quantity: "1" });
    expect(await db().select().from(stockAdjustments).where(eq(stockAdjustments.itemId, world.item2.id))).toHaveLength(0);
  });
});

describe("references to other records", () => {
  it("a shipment refuses a foreign party or invoice", async () => {
    await expect(mine.shipment.create({ partyId: world.party2.id })).rejects.toThrow(NOT_OURS);
    await expect(mine.shipment.create({ invoiceId: foreignInvoiceId })).rejects.toThrow(NOT_OURS);
    await expect(mine.shipment.create({ partyId: world.party1.id })).resolves.toBeDefined();
  });

  it("a shipment already saved with foreign ids does not show their names", async () => {
    const [row] = await db().insert(shipments)
      .values({ businessId: world.business1.id, partyId: world.party2.id, invoiceId: foreignInvoiceId, status: "pending" }).returning();
    expect(await mine.shipment.getById({ id: row!.id })).toMatchObject({ invoiceNumber: null, partyName: null });
    const { data } = await mine.shipment.list({ page: 1, limit: 100 });
    expect(data.find((s) => s.id === row!.id)).toMatchObject({ invoiceNumber: null, partyName: null });
  });

  it("no document type can refer to a foreign invoice, and GSTR-1 never prints its number", async () => {
    const input = {
      partyId: world.party1.id, type: "sale", lineItems: [line({ taxPercent: "18" })],
      invoiceDate: "2026-05-10T10:00:00.000Z", referenceDocumentId: foreignInvoiceId,
    } as never;
    for (const router of ["debitNote", "creditNote", "quotation", "deliveryChallan", "proforma"] as const) {
      await expect(mine[router].create(input), router).rejects.toThrow(NOT_OURS);
    }
    // one saved before the check
    const note = await mine.debitNote.create({ ...(input as object), referenceDocumentId: undefined } as never);
    await db().update(invoices).set({ referenceDocumentId: foreignInvoiceId }).where(eq(invoices.id, note.id));
    expect(JSON.stringify(await mine.gst.gstr1({ year: 2026, month: 5 }))).not.toContain("THEIRS-777");
  });

  it("expenses, categorisation rules, targets and ledger accounts refuse foreign ids", async () => {
    const account = await createBankAccount(db(), world.business2.id, { currentBalance: "500.00", isDefault: false });
    const rule = { matchField: "narration", matchType: "contains", matchValue: "x", action: "ignore" } as const;
    await expect(mine.expense.create({ category: "X", amount: "5.00", mode: "bank", bankAccountId: account.id })).rejects.toThrow(NOT_OURS);
    await expect(mine.bankRecon.ruleCreate({ ...rule, partyId: world.party2.id })).rejects.toThrow(NOT_OURS);
    const saved = await mine.bankRecon.ruleCreate(rule);
    await expect(mine.bankRecon.ruleUpdate({ id: saved.id, data: { bankAccountId: account.id } })).rejects.toThrow(NOT_OURS);
    await expect(mine.bankRecon.ruleUpdate({ id: saved.id, data: { partyId: world.party2.id } })).rejects.toThrow(NOT_OURS);
    await expect(mine.target.create({
      userId: world.ramesh.id, targetType: "item_quantity", targetValue: "10", itemId: world.item2.id, periodType: "monthly",
      periodStart: "2026-05-01T00:00:00.000Z", periodEnd: "2026-05-31T00:00:00.000Z",
    } as never)).rejects.toThrow(NOT_OURS);
    const theirLedger = await theirs.account.create({ code: "9100", name: "Theirs", accountType: "asset" });
    await expect(mine.account.create({ code: "9101", name: "Mine", accountType: "asset", parentId: theirLedger.id })).rejects.toThrow(NOT_OURS);
    const [row] = await db().select().from(bankAccounts).where(eq(bankAccounts.id, account.id));
    expect(row!.currentBalance).toBe("500.00");
  });
});

describe("bank transactions that imitate a payment's", () => {
  async function foreignPayment() {
    const account = await createBankAccount(db(), world.business2.id, { currentBalance: "0.00", isDefault: false });
    const party = await createParty(db(), world.business2.id, {});
    const payment = await theirs.payment.create({ partyId: party.id, amount: "100.00", mode: "bank", bankAccountId: account.id });
    const balance = async () => (await db().select().from(bankAccounts).where(eq(bankAccounts.id, account.id)))[0]!.currentBalance;
    return { payment, balance };
  }
  const myAccount = () => createBankAccount(db(), world.business1.id, { currentBalance: "0.00", isDefault: false });

  it("cannot be entered by hand", async () => {
    const { payment } = await foreignPayment();
    const account = await myAccount();
    for (const referenceType of ["payment", "expense", "gateway_charge", "gateway_settlement"]) {
      await expect(mine.bankAccount.addTransaction({
        bankAccountId: account.id, type: "withdrawal", amount: "9999.00", referenceType, referenceId: payment.id,
      })).rejects.toThrow(/reserved/);
    }
    await expect(mine.bankAccount.addTransaction({ bankAccountId: account.id, type: "deposit", amount: "1.00", referenceType: "cheque" })).resolves.toBeDefined();
  });

  it.each(["update", "delete"] as const)("one already saved is ignored by the other business's payment %s", async (action) => {
    const { payment, balance } = await foreignPayment();
    const account = await myAccount();
    // Move the genuine row behind the planted one, the order `LIMIT 1` would read them in.
    const [genuine] = await db().delete(bankTransactions).where(eq(bankTransactions.referenceId, payment.id)).returning();
    const [planted] = await db().insert(bankTransactions).values({
      businessId: world.business1.id, bankAccountId: account.id, type: "withdrawal", amount: "9999.00",
      referenceType: "payment", referenceId: payment.id, transactionDate: new Date(),
    }).returning();
    await db().insert(bankTransactions).values(genuine!);

    if (action === "delete") await theirs.payment.delete({ id: payment.id });
    else await theirs.payment.update({ id: payment.id, amount: "70.00" });
    expect(await balance()).toBe(action === "delete" ? "0.00" : "70.00");
    expect(await db().select().from(bankTransactions).where(eq(bankTransactions.id, planted!.id))).toHaveLength(1);
  });
});

describe("an API key stays inside its organisation", () => {
  // ramesh also owns tenant2; the key is tenant1's.
  const key = (tenantId: string) => createCallerFactory(appRouter)({
    ...createTestContext({ user: { id: world.ramesh.id, email: world.ramesh.email, name: world.ramesh.name }, tenantId }),
    viaApiKey: true,
  });
  beforeAll(async () => {
    await getControlDb().insert(tenantMembers).values({ tenantId: world.tenant2.id, userId: world.ramesh.id, role: "owner", acceptedAt: new Date() });
  });

  it("cannot export or import another organisation its user owns", async () => {
    const k = key(world.tenant1.id);
    await expect(k.selfExport.request({ tenantId: world.tenant2.id })).rejects.toThrow(/another organization/);
    await expect(k.selfImport.request({ tenantId: world.tenant2.id })).rejects.toThrow(/another organization/);
    await expect(k.selfExport.request({ tenantId: world.tenant1.id })).resolves.toHaveProperty("token");
  });

  it("lists only its own organisation and cannot create or join one", async () => {
    const k = key(world.tenant1.id);
    expect((await k.tenant.list()).map((t) => t.tenantId)).toEqual([world.tenant1.id]);
    await expect(k.tenant.create()).rejects.toThrow(/API keys cannot/);
    await expect(k.tenant.myInvitations()).rejects.toThrow(/API keys cannot/);
    await expect(k.tenant.acceptInvitation({ token: "x" })).rejects.toThrow(/API keys cannot/);
    await expect(k.tenant.acceptById({ invitationId: world.tenant2.id })).rejects.toThrow(/API keys cannot/);
  });
});
