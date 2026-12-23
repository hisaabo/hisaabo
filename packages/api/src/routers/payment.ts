import { eq, and, sql, desc, notInArray, inArray, isNull } from "drizzle-orm";
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { payments, paymentAllocations, invoices, parties, businesses, bankAccounts, bankTransactions } from "@hisaabo/db";
import { createPaymentSchema, idempotencyInputSchema, updatePaymentSchema, paginationSchema, money } from "@hisaabo/shared";
import { router, viewerProcedure, memberProcedure, adminProcedure, type TenantDatabase, type AppAbility } from "../trpc.js";
import { requireCan } from "../lib/permissions.js";
import { logAudit } from "../lib/audit.js";
import { claimIdempotencyKey, completeIdempotencyKey, replayedRecordGone } from "../lib/idempotency.js";
import { escapeLike } from "../lib/escape-like.js";
import { buildBusinessDateFilter } from "../lib/business-date.js";
import { releaseStatementMatches } from "../lib/statement-matches.js";
import { processGatewayPayment, reverseGatewayPayment } from "../lib/gateway.js";
import { ensureTdsReceivableAccount, findEffectiveTdsSection } from "../lib/tds-sections.js";
import { emitNotificationEvent, withNotificationSavepoint } from "../lib/notifications/index.js";

const ASSIGN_CHUNK_SIZE = 500;

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

type PaymentTx = Parameters<Parameters<TenantDatabase["transaction"]>[0]>[0];

// Allocations must fit inside the payment itself.
type TdsAllocation = { amount: string; tdsAmount?: string; tdsSectionCode?: string | null; tdsRate?: string | null };

/**
 * Allocation / TDS invariants (BOUND-ONLY, see docs/architecture/tds.md):
 *
 *  - no TDS: the allocations must fit inside the cash payment;
 *  - with TDS: gross allocations == net cash + TDS exactly;
 *  - per allocation: 0 < tdsAmount <= its gross amount; a section code and a
 *    rate (0 < rate <= 100) are required when tdsAmount > 0 and must be absent
 *    when it is 0.
 *
 * The rate is stored as metadata only. It is deliberately NOT cross-checked
 * against `rate x gross`: TDS is commonly computed on the pre-GST taxable
 * value (invoice 10,000 + 18% GST = 11,800; 10% TDS on 10,000 = 1,000), and the
 * amount the customer actually withheld is the source of truth.
 */
export function assertAllocationsFitPayment(allocations: TdsAllocation[], paymentAmount: string) {
  const gross = money.sum(allocations.map((a) => a.amount));
  const tds = money.sum(allocations.map((a) => a.tdsAmount || "0"));
  if (money.compare(gross, paymentAmount) > 0 && money.compare(tds, "0") === 0) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "Allocations exceed the payment amount" });
  }
  if (money.compare(tds, "0") > 0 && money.compare(gross, money.add(paymentAmount, tds)) !== 0) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "Gross allocations must equal net payment plus TDS" });
  }
  for (const alloc of allocations) {
    const amount = alloc.tdsAmount || "0";
    if (money.compare(amount, alloc.amount) > 0) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "TDS amount cannot exceed gross allocation" });
    }
    const hasSection = Boolean(alloc.tdsSectionCode);
    const hasRate = alloc.tdsRate !== undefined && alloc.tdsRate !== null && alloc.tdsRate !== "";
    if (money.compare(amount, "0") > 0 && (!hasSection || !hasRate || money.compare(alloc.tdsRate || "0", "0") <= 0)) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "TDS amount requires section code and rate" });
    }
    if (money.compare(amount, "0") > 0 && money.compare(alloc.tdsRate || "0", "100") > 0) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "TDS rate must be between 0 and 100" });
    }
    if (money.compare(amount, "0") === 0 && (hasSection || hasRate)) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "TDS section and rate require a positive TDS amount" });
    }
  }
}

// Fail with a clean NOT_FOUND before any payment row is written; otherwise an
// unknown invoice id surfaces as a foreign-key violation (HTTP 500).
async function assertInvoicesExist(tx: PaymentTx, businessId: string, invoiceIds: string[]) {
  const ids = [...new Set(invoiceIds)];
  if (ids.length === 0) return;
  const found = await tx.select({ id: invoices.id }).from(invoices)
    .where(and(inArray(invoices.id, ids), eq(invoices.businessId, businessId)));
  if (found.length !== ids.length) {
    throw new TRPCError({ code: "NOT_FOUND", message: "Invoice not found" });
  }
}

// Lock the target invoice and make sure this payment may be applied to it.
async function assertAllocationAllowed(
  tx: PaymentTx,
  businessId: string,
  partyId: string,
  alloc: TdsAllocation & { invoiceId: string },
  paymentDate: Date = new Date(),
  // Allocations carried over unchanged by payment.update were validated when
  // first recorded; re-checking the section would block e.g. a notes edit on an
  // old receipt after its section was later deactivated.
  opts: { skipSectionCheck?: boolean } = {},
) {
  const [inv] = await tx.select({
    totalAmount: invoices.totalAmount,
    amountPaid: invoices.amountPaid,
    partyId: invoices.partyId,
    status: invoices.status,
    documentType: invoices.documentType,
    type: invoices.type,
    deletedAt: invoices.deletedAt,
  }).from(invoices)
    .where(and(eq(invoices.id, alloc.invoiceId), eq(invoices.businessId, businessId)))
    .limit(1)
    .for("update");

  if (!inv) throw new TRPCError({ code: "NOT_FOUND", message: "Invoice not found" });
  if (inv.deletedAt || inv.status === "cancelled" || inv.documentType !== "invoice") {
    throw new TRPCError({ code: "BAD_REQUEST", message: "Payments cannot be applied to this invoice" });
  }
  if (money.compare(alloc.tdsAmount || "0", "0") > 0) {
    if (inv.type !== "sale") {
      throw new TRPCError({ code: "BAD_REQUEST", message: "TDS is supported only for sales invoices" });
    }
    // Section validity is judged on the business-local (IST) calendar date of
    // the receipt, not on the raw instant (see tds-sections.ts).
    if (!opts.skipSectionCheck) {
      const section = await findEffectiveTdsSection(tx, businessId, alloc.tdsSectionCode || "", paymentDate);
      if (!section) throw new TRPCError({ code: "BAD_REQUEST", message: "TDS section is not active" });
    }
  }
  if (inv.partyId !== partyId) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "Invoice belongs to a different party than the payment" });
  }
  const balance = money.sub(inv.totalAmount, inv.amountPaid);
  if (money.compare(alloc.amount, balance) > 0) {
    throw new TRPCError({ code: "BAD_REQUEST", message: `Allocation ${alloc.amount} exceeds invoice balance ${balance}` });
  }
}

// Posting to a bank account needs visibility of it (sellers have none) and it
// must belong to this business.
async function assertBankAccountUsable(tx: PaymentTx, ability: AppAbility, businessId: string, bankAccountId: string) {
  requireCan(ability, "read", "BankAccount");
  const [account] = await tx.select({ id: bankAccounts.id })
    .from(bankAccounts)
    .where(and(eq(bankAccounts.id, bankAccountId), eq(bankAccounts.businessId, businessId)))
    .limit(1);
  if (!account) throw new TRPCError({ code: "NOT_FOUND", message: "Bank account not found" });
}

/** A create response that carries a replay marker only when the caller sent an idempotencyKey. */
type WithReplayFlag<T> = T & { idempotentReplay?: boolean };

export const paymentRouter = router({
  list: viewerProcedure
    .input(z.object({
      partyId: z.string().uuid().nullish(),
      invoiceId: z.string().uuid().nullish(),
      fromDate: z.string().datetime().nullish(),
      toDate: z.string().datetime().nullish(),
      search: z.string().nullish(),
      ...paginationSchema.shape,
    }))
    .query(async ({ input, ctx }) => {
      requireCan(ctx.ability, "read", "Payment");
      const conditions = [eq(payments.businessId, ctx.businessId), isNull(payments.deletedAt)];
      if (input.partyId) conditions.push(eq(payments.partyId, input.partyId));
      if (input.invoiceId) conditions.push(eq(payments.invoiceId, input.invoiceId));
      conditions.push(...buildBusinessDateFilter(payments, { from: input.fromDate, to: input.toDate }));
      if (input.search) {
        conditions.push(
          sql`(${payments.paymentNumber} ILIKE ${'%' + escapeLike(input.search) + '%'} OR EXISTS (
            SELECT 1 FROM ${parties} p WHERE p.id = ${payments.partyId} AND p.name ILIKE ${'%' + escapeLike(input.search) + '%'}
          ))`
        );
      }

      const offset = (input.page - 1) * input.limit;

      const [data, [{ count }]] = await Promise.all([
        ctx.db.select({
          id: payments.id,
          paymentNumber: payments.paymentNumber,
          amount: payments.amount,
          discount: payments.discount,
          mode: payments.mode,
          paymentDate: payments.paymentDate,
          referenceNumber: payments.referenceNumber,
          notes: payments.notes,
          partyName: parties.name,
          partyId: parties.id,
          invoiceId: payments.invoiceId,
          bankAccountId: payments.bankAccountId,
        }).from(payments)
          .innerJoin(parties, eq(parties.id, payments.partyId))
          .where(and(...conditions))
          .orderBy(desc(payments.paymentDate), desc(payments.id))
          .limit(input.limit)
          .offset(offset),
        ctx.db.select({ count: sql<number>`count(*)::int` }).from(payments)
          .where(and(...conditions)),
      ]);

      return { data, total: count, page: input.page, limit: input.limit };
    }),

  // Return all unpaid/partially-paid invoices for a given party
  unpaidInvoices: viewerProcedure
    .input(z.object({ partyId: z.string().uuid() }))
    .query(async ({ input, ctx }) => {
      requireCan(ctx.ability, "read", "Invoice");
      const rows = await ctx.db.select({
        id: invoices.id,
        invoiceNumber: invoices.invoiceNumber,
        invoiceDate: invoices.invoiceDate,
        totalAmount: invoices.totalAmount,
        taxAmount: invoices.taxAmount,
        amountPaid: invoices.amountPaid,
        status: invoices.status,
        type: invoices.type,
      })
        .from(invoices)
        .where(
          and(
            eq(invoices.businessId, ctx.businessId),
            eq(invoices.partyId, input.partyId),
            eq(invoices.documentType, "invoice"),
            // Include drafts so payments can be recorded against them directly.
            // The atomic UPDATE in `create` will transition the invoice to
            // partial/paid as the balance is allocated.
            notInArray(invoices.status, ["paid", "cancelled"]),
          )
        )
        .orderBy(invoices.invoiceDate);

      return rows.map((inv) => ({
        ...inv,
        balance: money.sub(inv.totalAmount, inv.amountPaid),
        // Invoice value excluding GST: the usual base a customer deducts TDS on
        // (CBDT Circular 23/2017). Lets clients pre-fill a TDS amount.
        taxableValue: money.sub(inv.totalAmount, inv.taxAmount),
      }));
    }),

  // Return the default/most-recently-used bank account for this business
  defaultAccount: viewerProcedure
    .input(z.object({ partyId: z.string().uuid().optional() }).optional())
    .query(async ({ input, ctx }) => {
      requireCan(ctx.ability, "read", "BankAccount");

      let defaultAccountId: string | null = null;

      // Priority 1: If partyId provided, check how this party has been paying
      if (input?.partyId) {
        const partyPayments = await ctx.db.select({ bankAccountId: payments.bankAccountId })
          .from(payments)
          .where(
            and(
              eq(payments.businessId, ctx.businessId),
              eq(payments.partyId, input.partyId),
              sql`${payments.bankAccountId} IS NOT NULL`,
            )
          )
          .orderBy(desc(payments.paymentDate))
          .limit(3);

        if (partyPayments.length > 0 && partyPayments[0].bankAccountId) {
          // Use the most recent payment method for this party
          defaultAccountId = partyPayments[0].bankAccountId;
        }
      }

      // Priority 2: Business-wide most common recent payment method
      if (!defaultAccountId) {
        const recentPayments = await ctx.db.select({ bankAccountId: payments.bankAccountId })
          .from(payments)
          .where(
            and(
              eq(payments.businessId, ctx.businessId),
              sql`${payments.bankAccountId} IS NOT NULL`,
            )
          )
          .orderBy(desc(payments.paymentDate))
          .limit(5);

        const freq: Record<string, number> = {};
        for (const p of recentPayments) {
          if (p.bankAccountId) {
            freq[p.bankAccountId] = (freq[p.bankAccountId] ?? 0) + 1;
          }
        }

        let maxFreq = 0;
        for (const [id, count] of Object.entries(freq)) {
          if (count > maxFreq) {
            maxFreq = count;
            defaultAccountId = id;
          }
        }
      }

      // Priority 3: Fall back to the isDefault account
      if (!defaultAccountId) {
        const [defAccount] = await ctx.db.select({ id: bankAccounts.id })
          .from(bankAccounts)
          .where(
            and(
              eq(bankAccounts.businessId, ctx.businessId),
              eq(bankAccounts.isDefault, true),
            )
          )
          .limit(1);
        defaultAccountId = defAccount?.id ?? null;
      }

      if (!defaultAccountId) return null;

      // Security: always scope the final fetch by businessId to prevent
      // returning a bank account that belongs to a different business (defence-in-depth).
      const [account] = await ctx.db.select({
        id: bankAccounts.id,
        accountName: bankAccounts.accountName,
        accountType: bankAccounts.accountType,
        currentBalance: bankAccounts.currentBalance,
        isDefault: bankAccounts.isDefault,
      })
        .from(bankAccounts)
        .where(and(
          eq(bankAccounts.id, defaultAccountId),
          eq(bankAccounts.businessId, ctx.businessId),
        ))
        .limit(1);

      return account ?? null;
    }),

  create: memberProcedure.input(createPaymentSchema.and(idempotencyInputSchema)).mutation(async ({ input, ctx }) => {
    requireCan(ctx.ability, "create", "Payment");
    const idempotency = { businessId: ctx.businessId, userId: ctx.user!.id, scope: "payment.create", key: input.idempotencyKey, input };
    const created = await ctx.db.transaction(async (tx) => {
      // An idempotency key that was already used with this exact input is a replay:
      // recognised here, before anything is written or any side effect runs.
      const claim = await claimIdempotencyKey(tx, idempotency);
      if (claim.kind === "replay") return { replayed: true as const, resourceId: claim.resourceId };

      // Security: validate that partyId belongs to the current business.
      const [partyCheck] = await tx.select({ id: parties.id, name: parties.name, type: parties.type })
        .from(parties)
        .where(and(eq(parties.id, input.partyId), eq(parties.businessId, ctx.businessId)))
        .limit(1);
      if (!partyCheck) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Party not found in this business" });
      }
      if (input.allocations?.some((alloc) => money.compare(alloc.tdsAmount || "0", "0") > 0) && partyCheck.type !== "customer") {
        throw new TRPCError({ code: "BAD_REQUEST", message: "TDS is supported only for customer receipts" });
      }

      if (input.bankAccountId) {
        await assertBankAccountUsable(tx, ctx.ability, ctx.businessId, input.bankAccountId);
      }
      if (input.allocations?.length) assertAllocationsFitPayment(input.allocations, input.amount);
      await assertInvoicesExist(
        tx,
        ctx.businessId,
        input.allocations?.length ? input.allocations.map((a) => a.invoiceId) : input.invoiceId ? [input.invoiceId] : [],
      );
      // The derived ledger posts withheld TDS to system account 1600; guarantee
      // it exists (or fail cleanly) before anything is written.
      if (input.allocations?.some((alloc) => money.compare(alloc.tdsAmount || "0", "0") > 0)) {
        await ensureTdsReceivableAccount(tx, ctx.businessId);
      }

      // Atomically generate payment number
      const [biz] = await tx.select({
        prefix: businesses.paymentPrefix,
        nextNum: businesses.nextPaymentNumber,
      }).from(businesses)
        .where(eq(businesses.id, ctx.businessId))
        .for("update");

      const paymentNumber = `${biz.prefix}-${String(biz.nextNum).padStart(5, "0")}`;

      await tx.update(businesses)
        .set({ nextPaymentNumber: biz.nextNum + 1 })
        .where(eq(businesses.id, ctx.businessId));

      // For multi-allocation payments, store the first invoice id as the primary reference
      // (for backward compat on the list view). For single-invoice, use input.invoiceId.
      const primaryInvoiceId = input.allocations?.length
        ? input.allocations[0].invoiceId
        : (input.invoiceId || null);

      const [payment] = await tx.insert(payments).values({
        businessId: ctx.businessId,
        partyId: input.partyId,
        invoiceId: primaryInvoiceId,
        amount: input.amount,
        discount: input.discount || "0",
        mode: input.mode,
        referenceNumber: input.referenceNumber,
        paymentDate: input.paymentDate ? new Date(input.paymentDate) : new Date(),
        notes: input.notes,
        paymentNumber,
        bankAccountId: input.bankAccountId || null,
        createdByUserId: ctx.user!.id,
        createdByName: ctx.user!.name,
      }).returning();

      // ── Invoice allocation logic ─────────────────────────────────────────
      const effectiveAllocations = input.allocations?.length
        ? input.allocations
        : input.invoiceId
          ? [{ invoiceId: input.invoiceId, amount: input.amount, tdsAmount: "0" }]
          : [];

      for (const alloc of effectiveAllocations) {
        await assertAllocationAllowed(tx, ctx.businessId, input.partyId, alloc, input.paymentDate ? new Date(input.paymentDate) : new Date());

        // Single SQL: update amountPaid and status atomically
        await tx.execute(sql`
          UPDATE invoices SET
            amount_paid = amount_paid::numeric + ${alloc.amount}::numeric,
            status = CASE
              WHEN (amount_paid::numeric + ${alloc.amount}::numeric) >= total_amount::numeric THEN 'paid'
              WHEN (amount_paid::numeric + ${alloc.amount}::numeric) > 0 THEN 'partial'
              ELSE status
            END,
            updated_at = NOW()
          WHERE id = ${alloc.invoiceId} AND business_id = ${ctx.businessId}
        `);
      }

      // ── Write payment allocations to junction table ──────────────────────
      if (effectiveAllocations.length > 0) {
        await tx.insert(paymentAllocations).values(
          effectiveAllocations.map((alloc) => ({
            paymentId: payment.id,
            invoiceId: alloc.invoiceId,
            amount: alloc.amount,
            tdsAmount: alloc.tdsAmount || "0",
            tdsSectionCode: alloc.tdsSectionCode || null,
            tdsRate: alloc.tdsRate || null,
          }))
        );
      }

      // ── Bank account transaction ─────────────────────────────────────────
      if (input.bankAccountId) {
        const [account] = await tx
          .select({ currentBalance: bankAccounts.currentBalance })
          .from(bankAccounts)
          .where(
            and(
              eq(bankAccounts.id, input.bankAccountId),
              eq(bankAccounts.businessId, ctx.businessId)
            )
          )
          .for("update")
          .limit(1);

        if (account) {
          // Determine direction: sale payments are deposits, purchase payments are withdrawals.
          // Check the type of the first linked invoice if any.
          let txType: "deposit" | "withdrawal" = "deposit";
          if (effectiveAllocations.length > 0) {
            const [inv] = await tx.select({ type: invoices.type })
              .from(invoices)
              .where(eq(invoices.id, effectiveAllocations[0].invoiceId))
              .limit(1);
            if (inv?.type === "purchase") txType = "withdrawal";
          }

          const newBalance =
            txType === "deposit"
              ? money.add(account.currentBalance, input.amount)
              : money.sub(account.currentBalance, input.amount);

          await tx.insert(bankTransactions).values({
            businessId: ctx.businessId,
            bankAccountId: input.bankAccountId,
            type: txType,
            amount: input.amount,
            description: `Payment ${paymentNumber}`,
            referenceType: "payment",
            referenceId: payment.id,

            transactionDate: payment.paymentDate,
          });

          await tx.update(bankAccounts)
            .set({ currentBalance: newBalance, updatedAt: new Date() })
            .where(eq(bankAccounts.id, input.bankAccountId));
        }
      }

      // In a savepoint: a notification failure must never roll back the payment.
      await withNotificationSavepoint(tx, "payment", (sp) => emitPaymentNotification(sp, {
        tenantId: ctx.tenantId,
        businessId: ctx.businessId,
        actorUserId: ctx.user!.id,
        viaApiKey: !!ctx.viaApiKey,
        payment,
        partyName: partyCheck.name,
        partyType: partyCheck.type,
        invoiceIds: effectiveAllocations.map((a) => a.invoiceId),
      }));

      // ── Gateway charge + settlement ─────────────────────────────────
      if (input.bankAccountId) {
        const [gwAccount] = await tx
          .select({ accountType: bankAccounts.accountType })
          .from(bankAccounts)
          .where(eq(bankAccounts.id, input.bankAccountId))
          .limit(1);

        if (gwAccount?.accountType === "payment_gateway") {
          await processGatewayPayment(tx, {
            businessId: ctx.businessId,
            paymentId: payment.id,
            paymentNumber: payment.paymentNumber ?? payment.id,
            bankAccountId: input.bankAccountId,
            amount: input.amount,
            mode: input.mode,
            paymentDate: payment.paymentDate,
          });
        }
      }

      await completeIdempotencyKey(tx, claim, payment.id);
      return { replayed: false as const, payment };
    });
    if (created.replayed) {
      // Answer with the LIVE payment, flagged as a replay; if it was deleted since, say so.
      const [live] = await ctx.db
        .select()
        .from(payments)
        .where(and(eq(payments.id, created.resourceId), eq(payments.businessId, ctx.businessId), isNull(payments.deletedAt)))
        .limit(1);
      if (!live) throw replayedRecordGone("payment");
      const replay: WithReplayFlag<typeof live> = { ...live, idempotentReplay: true };
      return replay;
    }
    const payment = created.payment;

    await logAudit(ctx.db, {
      businessId: ctx.businessId,
      userId: ctx.user!.id,
      action: "payment.create",
      entityType: "payment",
      entityId: payment.id,
      metadata: { paymentNumber: payment.paymentNumber, amount: payment.amount, mode: payment.mode },
      ipAddress: ctx.ipAddress,
      source: ctx.source,
    });

    // A caller that sent a key is told this call really created the record.
    const response: WithReplayFlag<typeof payment> = input.idempotencyKey ? { ...payment, idempotentReplay: false } : payment;
    return response;
  }),

  getById: viewerProcedure
    .input(z.object({ id: z.string().uuid() }))
    .query(async ({ input, ctx }) => {
      requireCan(ctx.ability, "read", "Payment");
      const [payment] = await ctx.db.select({
        id: payments.id,
        paymentNumber: payments.paymentNumber,
        amount: payments.amount,
        discount: payments.discount,
        mode: payments.mode,
        paymentDate: payments.paymentDate,
        referenceNumber: payments.referenceNumber,
        notes: payments.notes,
        partyId: payments.partyId,
        partyName: parties.name,
        invoiceId: payments.invoiceId,
        bankAccountId: payments.bankAccountId,
      }).from(payments)
        .innerJoin(parties, eq(parties.id, payments.partyId))
        .where(and(eq(payments.id, input.id), eq(payments.businessId, ctx.businessId)))
        .limit(1);

      if (!payment) return null;

      // Find all invoices this payment was allocated to via the allocations table
      const allocations = await ctx.db
        .select({
          invoiceId: paymentAllocations.invoiceId,
          allocAmount: paymentAllocations.amount,
          tdsAmount: paymentAllocations.tdsAmount,
          tdsSectionCode: paymentAllocations.tdsSectionCode,
          tdsRate: paymentAllocations.tdsRate,
          invoiceNumber: invoices.invoiceNumber,
          invoiceDate: invoices.invoiceDate,
          totalAmount: invoices.totalAmount,
          amountPaid: invoices.amountPaid,
          status: invoices.status,
        })
        .from(paymentAllocations)
        .innerJoin(invoices, eq(invoices.id, paymentAllocations.invoiceId))
        .where(eq(paymentAllocations.paymentId, input.id));

      // Fall back to single invoice_id if no allocations exist (legacy payments)
      let linkedInvoices = allocations.map(a => ({
        invoiceId: a.invoiceId,
        invoiceNumber: a.invoiceNumber,
        invoiceDate: a.invoiceDate,
        totalAmount: a.totalAmount,
        amountPaid: a.amountPaid,
        status: a.status,
        amount: a.allocAmount,
        tdsAmount: a.tdsAmount,
        tdsSectionCode: a.tdsSectionCode,
        tdsRate: a.tdsRate,
      }));

      if (linkedInvoices.length === 0 && payment.invoiceId) {
        const [inv] = await ctx.db.select({
          id: invoices.id,
          invoiceNumber: invoices.invoiceNumber,
          invoiceDate: invoices.invoiceDate,
          totalAmount: invoices.totalAmount,
          amountPaid: invoices.amountPaid,
          status: invoices.status,
        }).from(invoices).where(and(eq(invoices.id, payment.invoiceId), eq(invoices.businessId, ctx.businessId))).limit(1);
        if (inv) {
          linkedInvoices = [{
            invoiceId: inv.id,
            invoiceNumber: inv.invoiceNumber,
            invoiceDate: inv.invoiceDate,
            totalAmount: inv.totalAmount,
            amountPaid: inv.amountPaid,
            status: inv.status,
            amount: payment.amount,
            tdsAmount: "0",
            tdsSectionCode: null,
            tdsRate: null,
          }];
        }
      }

      return { ...payment, linkedInvoices };
    }),

  update: memberProcedure.input(updatePaymentSchema).mutation(async ({ input, ctx }) => {
    requireCan(ctx.ability, "update", "Payment");
    const updated = await ctx.db.transaction(async (tx) => {
      // 1. Fetch the existing payment. A deleted payment is not editable: its
      // allocations and bank transaction are already reversed, and an edit would
      // book them again for a payment that stays deleted.
      const [existing] = await tx.select()
        .from(payments)
        .where(and(eq(payments.id, input.id), eq(payments.businessId, ctx.businessId), isNull(payments.deletedAt)))
        .for("update")
        .limit(1);

      if (!existing) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Payment not found" });
      }

      if (input.allocations?.some((alloc) => money.compare(alloc.tdsAmount || "0", "0") > 0)) {
        const [party] = await tx.select({ type: parties.type })
          .from(parties)
          .where(and(eq(parties.id, existing.partyId), eq(parties.businessId, ctx.businessId)))
          .limit(1);
        if (!party || party.type !== "customer") {
          throw new TRPCError({ code: "BAD_REQUEST", message: "TDS is supported only for customer receipts" });
        }
      }

      if (input.bankAccountId) {
        await assertBankAccountUsable(tx, ctx.ability, ctx.businessId, input.bankAccountId);
      }
      if (input.allocations !== undefined) {
        assertAllocationsFitPayment(input.allocations, input.amount ?? existing.amount);
      }

      // 2. Reverse old invoice allocations (per-allocation for multi-invoice payments)
      const existingAllocations = await tx.select({
        invoiceId: paymentAllocations.invoiceId,
        amount: paymentAllocations.amount,
        tdsAmount: paymentAllocations.tdsAmount,
        tdsSectionCode: paymentAllocations.tdsSectionCode,
        tdsRate: paymentAllocations.tdsRate,
      }).from(paymentAllocations).where(eq(paymentAllocations.paymentId, existing.id));

      const hasExistingTds = existingAllocations.some((a) => money.compare(a.tdsAmount || "0", "0") > 0);
      const isMultiAllocation = existingAllocations.length > 1;

      if (!input.allocations && input.amount !== undefined && money.compare(input.amount, existing.amount) !== 0) {
        if (hasExistingTds || isMultiAllocation) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              "Allocations are required when changing the payment amount of a payment that is split across invoices or carries TDS. " +
              "Edit this payment on the web app, where you can re-allocate it.",
          });
        }
      }

      if (existingAllocations.length > 0) {
        for (const alloc of existingAllocations) {
          await tx.execute(sql`
            UPDATE invoices SET
              amount_paid = GREATEST(amount_paid::numeric - ${alloc.amount}::numeric, 0),
              status = CASE
                WHEN GREATEST(amount_paid::numeric - ${alloc.amount}::numeric, 0) >= total_amount::numeric THEN 'paid'::invoice_status
                WHEN GREATEST(amount_paid::numeric - ${alloc.amount}::numeric, 0) > 0 THEN 'partial'::invoice_status
                ELSE 'sent'::invoice_status
              END,
              updated_at = NOW()
            WHERE id = ${alloc.invoiceId} AND business_id = ${ctx.businessId}
          `);
        }
        await tx.delete(paymentAllocations).where(eq(paymentAllocations.paymentId, existing.id));
      } else if (existing.invoiceId) {
        // Legacy fallback: no allocation rows, reverse full amount on single invoice
        await tx.execute(sql`
          UPDATE invoices SET
            amount_paid = GREATEST(amount_paid::numeric - ${existing.amount}::numeric, 0),
            status = CASE
              WHEN GREATEST(amount_paid::numeric - ${existing.amount}::numeric, 0) >= total_amount::numeric THEN 'paid'::invoice_status
              WHEN GREATEST(amount_paid::numeric - ${existing.amount}::numeric, 0) > 0 THEN 'partial'::invoice_status
              ELSE 'sent'::invoice_status
            END,
            updated_at = NOW()
          WHERE id = ${existing.invoiceId} AND business_id = ${ctx.businessId}
        `);
      }

      // 3a. Reverse old gateway operations (before reversing the main bank txn)
      await reverseGatewayPayment(tx, {
        businessId: ctx.businessId,
        paymentId: existing.id,
      });

      // 3b. Reverse old bank transaction
      if (existing.bankAccountId) {
        const [bankTxn] = await tx.select({ type: bankTransactions.type, amount: bankTransactions.amount })
          .from(bankTransactions)
          .where(and(
            eq(bankTransactions.businessId, ctx.businessId),
            eq(bankTransactions.referenceType, "payment"),
            eq(bankTransactions.referenceId, existing.id)
          ))
          .limit(1);

        if (bankTxn) {
          const [account] = await tx.select({ currentBalance: bankAccounts.currentBalance })
            .from(bankAccounts)
            .where(eq(bankAccounts.id, existing.bankAccountId))
            .for("update").limit(1);

          if (account) {
            const revBal = bankTxn.type === "deposit"
              ? money.sub(account.currentBalance, bankTxn.amount)
              : money.add(account.currentBalance, bankTxn.amount);
            await tx.update(bankAccounts)
              .set({ currentBalance: revBal, updatedAt: new Date() })
              .where(eq(bankAccounts.id, existing.bankAccountId));
          }

          await tx.delete(bankTransactions).where(and(
            eq(bankTransactions.businessId, ctx.businessId),
            eq(bankTransactions.referenceType, "payment"),
            eq(bankTransactions.referenceId, existing.id)
          ));
        }
      }

      // 4. Update payment record
      const newAmount = input.amount ?? existing.amount;
      const newMode = input.mode ?? existing.mode;
      const newBankAccountId = input.bankAccountId === null ? null : (input.bankAccountId ?? existing.bankAccountId);
      const newDate = input.paymentDate ? new Date(input.paymentDate) : existing.paymentDate;

      const primaryInvoiceId = input.allocations !== undefined
        ? input.allocations[0]?.invoiceId ?? null
        : existingAllocations.length === 1 && !hasExistingTds
          ? existingAllocations[0].invoiceId
          : existing.invoiceId;

      if (input.allocations !== undefined && input.allocations.length > 0) {
        await assertInvoicesExist(tx, ctx.businessId, input.allocations.map((a) => a.invoiceId));
      }

      const [result] = await tx.update(payments)
        .set({
          amount: newAmount,
          discount: input.discount ?? existing.discount,
          mode: newMode,
          referenceNumber: input.referenceNumber === null ? null : (input.referenceNumber ?? existing.referenceNumber),
          notes: input.notes === null ? null : (input.notes ?? existing.notes),
          bankAccountId: newBankAccountId,
          paymentDate: newDate,
          invoiceId: primaryInvoiceId,
        })
        .where(and(eq(payments.id, input.id), eq(payments.businessId, ctx.businessId)))
        .returning();

      // 5. Apply new allocations
      const newAllocations = input.allocations !== undefined
        ? input.allocations
        : existingAllocations.length === 1 && !hasExistingTds
          ? [{ invoiceId: existingAllocations[0].invoiceId, amount: newAmount, tdsAmount: "0" }]
          : existingAllocations.length > 0
            ? existingAllocations
            : primaryInvoiceId
            ? [{ invoiceId: primaryInvoiceId, amount: newAmount, tdsAmount: "0" }]
            : [];

      if (newAllocations.some((alloc) => money.compare(alloc.tdsAmount || "0", "0") > 0)) {
        await ensureTdsReceivableAccount(tx, ctx.businessId);
      }

      for (const alloc of newAllocations) {
        await assertAllocationAllowed(tx, ctx.businessId, existing.partyId, alloc, newDate, {
          skipSectionCheck: input.allocations === undefined,
        });

        // Single SQL: update amountPaid and status atomically
        await tx.execute(sql`
          UPDATE invoices SET
            amount_paid = amount_paid::numeric + ${alloc.amount}::numeric,
            status = CASE
              WHEN (amount_paid::numeric + ${alloc.amount}::numeric) >= total_amount::numeric THEN 'paid'
              WHEN (amount_paid::numeric + ${alloc.amount}::numeric) > 0 THEN 'partial'
              ELSE status
            END,
            updated_at = NOW()
          WHERE id = ${alloc.invoiceId} AND business_id = ${ctx.businessId}
        `);
      }

      // Write new payment allocations to junction table
      if (newAllocations.length > 0) {
        await tx.insert(paymentAllocations).values(
          newAllocations.map((alloc) => ({
            paymentId: existing.id,
            invoiceId: alloc.invoiceId,
            amount: alloc.amount,
            tdsAmount: alloc.tdsAmount || "0",
            tdsSectionCode: alloc.tdsSectionCode || null,
            tdsRate: alloc.tdsRate || null,
          }))
        );
      }

      // 6. Create new bank transaction if bank account set
      if (newBankAccountId) {
        const [account] = await tx.select({ currentBalance: bankAccounts.currentBalance })
          .from(bankAccounts)
          .where(and(eq(bankAccounts.id, newBankAccountId), eq(bankAccounts.businessId, ctx.businessId)))
          .for("update").limit(1);

        if (account) {
          let txType: "deposit" | "withdrawal" = "deposit";
          if (newAllocations.length > 0) {
            const [inv] = await tx.select({ type: invoices.type }).from(invoices)
              .where(eq(invoices.id, newAllocations[0].invoiceId)).limit(1);
            if (inv?.type === "purchase") txType = "withdrawal";
          }
          const newBal = txType === "deposit"
            ? money.add(account.currentBalance, newAmount)
            : money.sub(account.currentBalance, newAmount);

          await tx.insert(bankTransactions).values({
            businessId: ctx.businessId,
            bankAccountId: newBankAccountId,
            type: txType,
            amount: newAmount,
            description: `Payment ${existing.paymentNumber} (edited)`,
            referenceType: "payment",
            referenceId: existing.id,

            transactionDate: newDate,
          });

          await tx.update(bankAccounts)
            .set({ currentBalance: newBal, updatedAt: new Date() })
            .where(eq(bankAccounts.id, newBankAccountId));
        }
      }

      // 7. Process new gateway charge + settlement if the (new) account is a gateway
      if (newBankAccountId) {
        const [gwAccount] = await tx
          .select({ accountType: bankAccounts.accountType })
          .from(bankAccounts)
          .where(eq(bankAccounts.id, newBankAccountId))
          .limit(1);

        if (gwAccount?.accountType === "payment_gateway") {
          await processGatewayPayment(tx, {
            businessId: ctx.businessId,
            paymentId: existing.id,
            paymentNumber: existing.paymentNumber ?? existing.id,
            bankAccountId: newBankAccountId,
            amount: newAmount,
            mode: newMode,
            paymentDate: newDate,
          });
        }
      }

      return result;
    });

    logAudit(ctx.db, {
      businessId: ctx.businessId,
      userId: ctx.user!.id,
      action: "payment.update",
      entityType: "payment",
      entityId: updated.id,
      metadata: { paymentNumber: updated.paymentNumber },
      ipAddress: ctx.ipAddress,
      source: ctx.source,
    });

    return updated;
  }),

  delete: adminProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ input, ctx }) => {
      requireCan(ctx.ability, "delete", "Payment");
      const result = await ctx.db.transaction(async (tx) => {
        // Row lock before reading allocations: a concurrent delete, update or
        // assignAccount of this payment waits here, then sees the committed
        // result, so its effects are reversed exactly once.
        const [payment] = await tx.select()
          .from(payments)
          .where(and(eq(payments.id, input.id), eq(payments.businessId, ctx.businessId)))
          .for("update")
          .limit(1);

        if (!payment) return { success: false, payment: null };

        // Already soft-deleted — return early
        if (payment.deletedAt) return { success: true, payment: null };

        // Reverse invoice allocations (per-allocation for multi-invoice payments)
        const existingAllocations = await tx.select({
          invoiceId: paymentAllocations.invoiceId,
          amount: paymentAllocations.amount,
        }).from(paymentAllocations).where(eq(paymentAllocations.paymentId, payment.id));

        if (existingAllocations.length > 0) {
          for (const alloc of existingAllocations) {
            await tx.execute(sql`
              UPDATE invoices SET
                amount_paid = GREATEST(amount_paid::numeric - ${alloc.amount}::numeric, 0),
                status = CASE
                  WHEN GREATEST(amount_paid::numeric - ${alloc.amount}::numeric, 0) >= total_amount::numeric THEN 'paid'::invoice_status
                  WHEN GREATEST(amount_paid::numeric - ${alloc.amount}::numeric, 0) > 0 THEN 'partial'::invoice_status
                  ELSE 'sent'::invoice_status
                END,
                updated_at = NOW()
              WHERE id = ${alloc.invoiceId} AND business_id = ${ctx.businessId}
            `);
          }
          await tx.delete(paymentAllocations).where(eq(paymentAllocations.paymentId, payment.id));
        } else if (payment.invoiceId) {
          // Legacy fallback: no allocation rows, reverse full amount on single invoice
          await tx.execute(sql`
            UPDATE invoices SET
              amount_paid = GREATEST(amount_paid::numeric - ${payment.amount}::numeric, 0),
              status = CASE
                WHEN GREATEST(amount_paid::numeric - ${payment.amount}::numeric, 0) >= total_amount::numeric THEN 'paid'::invoice_status
                WHEN GREATEST(amount_paid::numeric - ${payment.amount}::numeric, 0) > 0 THEN 'partial'::invoice_status
                ELSE 'sent'::invoice_status
              END,
              updated_at = NOW()
            WHERE id = ${payment.invoiceId} AND business_id = ${ctx.businessId}
          `);
        }

        // Reverse gateway operations before the main bank txn reversal
        const removed = await reverseGatewayPayment(tx, {
          businessId: ctx.businessId,
          paymentId: payment.id,
        });

        // Reverse the bank transaction if applicable
        if (payment.bankAccountId) {
          const [account] = await tx
            .select({ currentBalance: bankAccounts.currentBalance })
            .from(bankAccounts)
            .where(eq(bankAccounts.id, payment.bankAccountId))
            .for("update")
            .limit(1);

          if (account) {
            // Find the original bank transaction for this payment
            const [bankTxn] = await tx
              .select({ type: bankTransactions.type, amount: bankTransactions.amount })
              .from(bankTransactions)
              .where(
                and(
                  eq(bankTransactions.businessId, ctx.businessId),
                  eq(bankTransactions.referenceType, "payment"),
                  eq(bankTransactions.referenceId, payment.id)
                )
              )
              .limit(1);

            if (bankTxn) {
              // Reverse: if it was a deposit, now subtract; if withdrawal, now add
              const newBalance = bankTxn.type === "deposit"
                ? money.sub(account.currentBalance, bankTxn.amount)
                : money.add(account.currentBalance, bankTxn.amount);

              await tx.update(bankAccounts)
                .set({ currentBalance: newBalance, updatedAt: new Date() })
                .where(eq(bankAccounts.id, payment.bankAccountId));

              // Delete the associated bank transaction
              const deletedTxns = await tx.delete(bankTransactions).where(
                and(
                  eq(bankTransactions.businessId, ctx.businessId),
                  eq(bankTransactions.referenceType, "payment"),
                  eq(bankTransactions.referenceId, payment.id)
                )
              ).returning({ id: bankTransactions.id });
              removed.bankTransactionIds.push(...deletedTxns.map((t) => t.id));
            }
          }
        }

        // Soft delete: set deletedAt timestamp
        await tx.update(payments)
          .set({ deletedAt: new Date() })
          .where(eq(payments.id, input.id));
        await releaseStatementMatches(tx, ctx.businessId, { paymentIds: [payment.id], ...removed });
        return { success: true, payment };
      });

      if (result.success && result.payment) {
        await logAudit(ctx.db, {
          businessId: ctx.businessId,
          userId: ctx.user!.id,
          action: "payment.delete",
          entityType: "payment",
          entityId: input.id,
          metadata: { paymentNumber: result.payment.paymentNumber, amount: result.payment.amount },
          ipAddress: ctx.ipAddress,
          source: ctx.source,
        });
      }

      return { success: result.success };
    }),

  // Payments with no bank account assigned
  untrackedPayments: viewerProcedure
    .input(z.object({
      search: z.string().nullish(),
      mode: z.enum(["cash", "bank", "upi", "cheque", "other"]).nullish(),
      fromDate: z.string().datetime().nullish(),
      toDate: z.string().datetime().nullish(),
      ...paginationSchema.shape,
    }))
    .query(async ({ input, ctx }) => {
      requireCan(ctx.ability, "read", "Payment");
      const offset = (input.page - 1) * input.limit;

      const conditions = [
        eq(payments.businessId, ctx.businessId),
        isNull(payments.deletedAt),
        sql`${payments.bankAccountId} IS NULL`,
      ];
      if (input.search) {
        conditions.push(
          sql`(${payments.paymentNumber} ILIKE ${'%' + escapeLike(input.search) + '%'} OR EXISTS (
            SELECT 1 FROM ${parties} p WHERE p.id = ${payments.partyId} AND p.name ILIKE ${'%' + escapeLike(input.search) + '%'}
          ))`
        );
      }
      if (input.mode) conditions.push(eq(payments.mode, input.mode));
      conditions.push(...buildBusinessDateFilter(payments, { from: input.fromDate, to: input.toDate }));

      const [data, [{ count }]] = await Promise.all([
        ctx.db.select({
          id: payments.id,
          paymentNumber: payments.paymentNumber,
          amount: payments.amount,
          mode: payments.mode,
          paymentDate: payments.paymentDate,
          referenceNumber: payments.referenceNumber,
          partyName: parties.name,
          partyId: parties.id,
        }).from(payments)
          .innerJoin(parties, eq(parties.id, payments.partyId))
          .where(and(...conditions))
          .orderBy(desc(payments.paymentDate), desc(payments.id))
          .limit(input.limit)
          .offset(offset),
        ctx.db.select({ count: sql<number>`count(*)::int` }).from(payments)
          .where(and(...conditions)),
      ]);

      return { data, total: count, page: input.page, limit: input.limit };
    }),

  // Assign a bank account to untracked payments — by specific IDs or by filter (bulk all matching)
  assignAccount: memberProcedure
    .input(z.object({
      paymentIds: z.array(z.string().uuid()).optional(), // specific IDs
      allMatching: z.boolean().optional(), // true = assign ALL untracked matching filters
      search: z.string().nullish(),
      mode: z.enum(["cash", "bank", "upi", "cheque", "other"]).nullish(),
      bankAccountId: z.string().uuid(),
    }))
    .mutation(async ({ input, ctx }) => {
      requireCan(ctx.ability, "update", "Payment");
      const result = await ctx.db.transaction(async (tx) => {
        // Verify bank account exists and belongs to this business. Not locked here:
        // update and delete lock the payment first and the account second, so this
        // must too (see below), or the two could deadlock.
        const [account] = await tx.select({ id: bankAccounts.id })
          .from(bankAccounts)
          .where(and(
            eq(bankAccounts.id, input.bankAccountId),
            eq(bankAccounts.businessId, ctx.businessId),
          ))
          .limit(1);

        if (!account) throw new TRPCError({ code: "NOT_FOUND", message: "Account not found" });

        let totalDeposited = "0.00";

        // Resolve payment IDs — either from explicit list or by querying all matching untracked
        let paymentIds = input.paymentIds || [];
        if (input.allMatching) {
          const matchConditions = [
            eq(payments.businessId, ctx.businessId),
            isNull(payments.deletedAt),
            sql`${payments.bankAccountId} IS NULL`,
          ];
          if (input.search) {
            matchConditions.push(
              sql`(${payments.paymentNumber} ILIKE ${'%' + escapeLike(input.search) + '%'} OR EXISTS (
                SELECT 1 FROM ${parties} p WHERE p.id = ${payments.partyId} AND p.name ILIKE ${'%' + escapeLike(input.search) + '%'}
              ))`
            );
          }
          if (input.mode) matchConditions.push(eq(payments.mode, input.mode));

          const allMatching = await tx.select({ id: payments.id })
            .from(payments)
            .where(and(...matchConditions));
          paymentIds = allMatching.map(p => p.id);
        }

        if (paymentIds.length === 0) return { assigned: 0 };

        // Load every eligible payment (untracked and owned by this business) up front.
        // Chunked so "allMatching" cannot exceed the Postgres bind-parameter limit.
        // Rows are locked in id order (concurrent calls cannot deadlock). A payment that
        // another request assigned or deleted while we waited no longer matches the
        // conditions and is skipped, so no payment is deposited twice.
        const uniqueIds = [...new Set(paymentIds)];
        const pmts: Array<{
          id: string; amount: string; paymentDate: Date; paymentNumber: string | null; invoiceId: string | null;
        }> = [];
        for (const ids of chunk([...uniqueIds].sort(), ASSIGN_CHUNK_SIZE)) {
          pmts.push(...await tx.select({
            id: payments.id,
            amount: payments.amount,
            paymentDate: payments.paymentDate,
            paymentNumber: payments.paymentNumber,
            invoiceId: payments.invoiceId,
          }).from(payments)
            .where(and(
              inArray(payments.id, ids),
              eq(payments.businessId, ctx.businessId),
              isNull(payments.deletedAt),
              sql`${payments.bankAccountId} IS NULL`,
            ))
            .orderBy(payments.id)
            .for("update"));
        }
        // Keep the caller's ordering; unknown or already-assigned ids are skipped.
        const order = new Map(uniqueIds.map((id, i) => [id, i]));
        pmts.sort((x, y) => order.get(x.id)! - order.get(y.id)!);

        // Linked invoice types decide deposit vs withdrawal.
        const invoiceIds = [...new Set(pmts.flatMap((p) => (p.invoiceId ? [p.invoiceId] : [])))];
        const invoiceTypes = new Map<string, string>();
        for (const ids of chunk(invoiceIds, ASSIGN_CHUNK_SIZE)) {
          const rows = await tx.select({ id: invoices.id, type: invoices.type })
            .from(invoices)
            .where(inArray(invoices.id, ids));
          for (const row of rows) invoiceTypes.set(row.id, row.type);
        }

        const txRows: Array<typeof bankTransactions.$inferInsert> = [];
        for (const pmt of pmts) {
          const txType: "deposit" | "withdrawal" =
            pmt.invoiceId && invoiceTypes.get(pmt.invoiceId) === "purchase" ? "withdrawal" : "deposit";

          totalDeposited = txType === "deposit"
            ? money.add(totalDeposited, pmt.amount)
            : money.sub(totalDeposited, pmt.amount);

          txRows.push({
            businessId: ctx.businessId,
            bankAccountId: input.bankAccountId,
            type: txType,
            amount: pmt.amount,
            description: `Payment ${pmt.paymentNumber || pmt.id} (assigned)`,
            referenceType: "payment",
            referenceId: pmt.id,
            transactionDate: pmt.paymentDate,
          });
        }

        for (const rows of chunk(txRows, ASSIGN_CHUNK_SIZE)) {
          await tx.update(payments)
            .set({ bankAccountId: input.bankAccountId })
            .where(inArray(payments.id, rows.map((r) => r.referenceId!)));
          await tx.insert(bankTransactions).values(rows);
        }

        // Update account balance once with net change
        await tx.update(bankAccounts)
          .set({
            currentBalance: sql`${bankAccounts.currentBalance}::numeric + ${totalDeposited}::numeric`,
            updatedAt: new Date(),
          })
          .where(eq(bankAccounts.id, input.bankAccountId));

        return { assigned: paymentIds.length, paymentIds };
      });

      if (result.assigned > 0 && result.paymentIds?.length) {
        logAudit(ctx.db, {
          businessId: ctx.businessId,
          userId: ctx.user!.id,
          action: "payment.reassignBankAccount",
          entityType: "payment",
          entityId: result.paymentIds[0],
          metadata: { paymentId: result.paymentIds[0], bankAccountId: input.bankAccountId, totalAssigned: result.assigned },
          ipAddress: ctx.ipAddress,
          source: ctx.source,
        });
      }

      return { assigned: result.assigned };
    }),
});

// ── Notifications ─────────────────────────────────────────────────────────

/**
 * Raise `payment.received` (money in) or `payment.made` (money out) inside the
 * payment's transaction. "Mine" for a received payment is the seller who
 * created the invoice it settles, so sellers hear about their own sales.
 * Callers run this inside withNotificationSavepoint (it may throw).
 */
async function emitPaymentNotification(
  tx: Parameters<Parameters<TenantDatabase["transaction"]>[0]>[0],
  args: {
    tenantId: string | null;
    businessId: string;
    actorUserId: string;
    viaApiKey: boolean;
    payment: { id: string; paymentNumber: string | null; amount: string };
    partyName: string;
    partyType: "customer" | "supplier";
    invoiceIds: string[];
  },
): Promise<void> {
  const [primary] = args.invoiceIds.length
    ? await tx.select({
      id: invoices.id,
      type: invoices.type,
      status: invoices.status,
      invoiceNumber: invoices.invoiceNumber,
      createdByUserId: invoices.createdByUserId,
    })
      .from(invoices)
      .where(and(eq(invoices.id, args.invoiceIds[0]), eq(invoices.businessId, args.businessId)))
      .limit(1)
    : [];
  const outgoing = primary ? primary.type === "purchase" : args.partyType === "supplier";
  const common = {
    tenantId: args.tenantId,
    businessId: args.businessId,
    actorUserId: args.actorUserId,
    actorKind: args.viaApiKey ? ("api_key" as const) : ("user" as const),
  };

  if (outgoing) {
    await emitNotificationEvent(tx, {
      ...common,
      type: "payment.made",
      payload: {
        paymentId: args.payment.id,
        paymentNumber: args.payment.paymentNumber,
        amount: args.payment.amount,
        partyName: args.partyName,
      },
      ownerUserId: args.actorUserId,
      dedupeKey: `payment.made:${args.payment.id}`,
    });
    return;
  }
  await emitNotificationEvent(tx, {
    ...common,
    type: "payment.received",
    payload: {
      paymentId: args.payment.id,
      paymentNumber: args.payment.paymentNumber,
      amount: args.payment.amount,
      partyName: args.partyName,
      invoiceId: primary?.id ?? null,
      invoiceNumber: primary?.invoiceNumber ?? null,
      invoiceFullyPaid: primary?.status === "paid",
    },
    ownerUserId: primary?.createdByUserId ?? args.actorUserId,
    dedupeKey: `payment.received:${args.payment.id}`,
  });
}
