import { eq, and, sql, desc, ilike, or, isNull } from "drizzle-orm";
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { expenses, bankAccounts, bankTransactions } from "@hisaabo/db";
import { createExpenseSchema, paginationSchema, partialWithoutDefaults, money } from "@hisaabo/shared";
import { router, viewerProcedure, memberProcedure, adminProcedure } from "../trpc.js";
import { requireCan } from "../lib/permissions.js";
import { logAudit } from "../lib/audit.js";
import { accountForMode, withdrawForExpense } from "../lib/expense-bank.js";
import { releaseStatementMatches } from "../lib/statement-matches.js";
import { escapeLike } from "../lib/escape-like.js";
import { buildBusinessDateFilter } from "../lib/business-date.js";

export const expenseRouter = router({
  list: viewerProcedure
    .input(z.object({
      category: z.string().optional(),
      search: z.string().optional(),
      fromDate: z.string().datetime().optional(),
      toDate: z.string().datetime().optional(),
      ...paginationSchema.shape,
    }))
    .query(async ({ input, ctx }) => {
      requireCan(ctx.ability, "read", "Expense");
      const conditions = [eq(expenses.businessId, ctx.businessId), isNull(expenses.deletedAt)];
      if (input.category) conditions.push(eq(expenses.category, input.category));
      conditions.push(...buildBusinessDateFilter(expenses, { from: input.fromDate, to: input.toDate }));
      if (input.search) {
        conditions.push(
          or(
            ilike(expenses.description, `%${escapeLike(input.search)}%`),
            ilike(expenses.category, `%${escapeLike(input.search)}%`)
          )!
        );
      }

      const offset = (input.page - 1) * input.limit;

      const [data, [{ count }]] = await Promise.all([
        ctx.db.select().from(expenses)
          .where(and(...conditions))
          .orderBy(desc(expenses.expenseDate), desc(expenses.id))
          .limit(input.limit)
          .offset(offset),
        ctx.db.select({ count: sql<number>`count(*)::int` }).from(expenses)
          .where(and(...conditions)),
      ]);

      return { data, total: count, page: input.page, limit: input.limit };
    }),

  create: memberProcedure.input(createExpenseSchema).mutation(async ({ input, ctx }) => {
    requireCan(ctx.ability, "create", "Expense");

    const expense = await ctx.db.transaction(async (tx) => {
      const [newExpense] = await tx.insert(expenses).values({
        ...input,
        businessId: ctx.businessId,
        expenseDate: input.expenseDate ? new Date(input.expenseDate) : new Date(),
        createdByUserId: ctx.user!.id,
        createdByName: ctx.user!.name,
      }).returning();

      // ── Bank account debit ─────────────────────────────────────────
      // If bankAccountId is explicitly provided, use it directly;
      // otherwise auto-resolve from payment mode.
      const accountId = input.bankAccountId ?? await accountForMode(tx, ctx.businessId, input.mode);
      if (accountId) await withdrawForExpense(tx, newExpense, accountId);

      return newExpense;
    });

    logAudit(ctx.db, {
      businessId: ctx.businessId,
      userId: ctx.user!.id,
      action: "expense.create",
      entityType: "expense",
      entityId: expense.id,
      metadata: { amount: expense.amount, category: expense.category },
      ipAddress: ctx.ipAddress,
      source: ctx.source,
    });

    return expense;
  }),

  update: memberProcedure
    .input(z.object({ id: z.string().uuid(), data: partialWithoutDefaults(createExpenseSchema) }))
    .mutation(async ({ input, ctx }) => {
      requireCan(ctx.ability, "update", "Expense");

      const updated = await ctx.db.transaction(async (tx) => {
        // A deleted expense is not editable: its withdrawal is already reversed, and an
        // edit would take the money out again for an expense that stays deleted.
        const [existing] = await tx.select()
          .from(expenses)
          .where(and(eq(expenses.id, input.id), eq(expenses.businessId, ctx.businessId), isNull(expenses.deletedAt)))
          .for("update")
          .limit(1);

        if (!existing) throw new TRPCError({ code: "NOT_FOUND", message: "Expense not found" });

        // Reverse old bank transaction if one exists
        const [oldBankTx] = await tx.select({
          id: bankTransactions.id,
          bankAccountId: bankTransactions.bankAccountId,
          amount: bankTransactions.amount,
        }).from(bankTransactions)
          .where(and(
            eq(bankTransactions.businessId, ctx.businessId),
            eq(bankTransactions.referenceType, "expense"),
            eq(bankTransactions.referenceId, input.id),
          ))
          .limit(1);

        if (oldBankTx) {
          const [account] = await tx.select({ currentBalance: bankAccounts.currentBalance })
            .from(bankAccounts)
            .where(eq(bankAccounts.id, oldBankTx.bankAccountId))
            .for("update")
            .limit(1);

          if (account) {
            const restoredBalance = money.add(account.currentBalance, oldBankTx.amount);
            await tx.update(bankAccounts)
              .set({ currentBalance: restoredBalance, updatedAt: new Date() })
              .where(eq(bankAccounts.id, oldBankTx.bankAccountId));
          }

          await tx.delete(bankTransactions).where(eq(bankTransactions.id, oldBankTx.id));
        }

        // Update the expense
        const newMode = input.data.mode ?? existing.mode;

        const [result] = await tx.update(expenses)
          .set({
            ...input.data,
            expenseDate: input.data.expenseDate ? new Date(input.data.expenseDate) : undefined,
          })
          .where(and(eq(expenses.id, input.id), eq(expenses.businessId, ctx.businessId)))
          .returning();

        // Create new bank transaction with updated values
        // An account named in the edit wins; otherwise the money stays with the account it
        // was paid from, unless the mode changed (then the account for the new mode).
        const accountId = input.data.bankAccountId
          ?? (oldBankTx && newMode === existing.mode ? oldBankTx.bankAccountId : null)
          ?? await accountForMode(tx, ctx.businessId, newMode);
        if (accountId) await withdrawForExpense(tx, result, accountId);

        return result;
      });

      logAudit(ctx.db, {
        businessId: ctx.businessId,
        userId: ctx.user!.id,
        action: "expense.update",
        entityType: "expense",
        entityId: updated.id,
        metadata: { expenseId: updated.id },
        ipAddress: ctx.ipAddress,
        source: ctx.source,
      });

      return updated;
    }),

  delete: adminProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ input, ctx }) => {
      requireCan(ctx.ability, "delete", "Expense");
      const [existing] = await ctx.db
        .select({ id: expenses.id, deletedAt: expenses.deletedAt })
        .from(expenses)
        .where(and(eq(expenses.id, input.id), eq(expenses.businessId, ctx.businessId)))
        .limit(1);

      if (!existing) return { success: true };
      if (existing.deletedAt) return { success: true }; // already soft-deleted

      await ctx.db.transaction(async (tx) => {
        // Soft-delete the expense
        await tx
          .update(expenses)
          .set({ deletedAt: new Date() })
          .where(and(eq(expenses.id, input.id), eq(expenses.businessId, ctx.businessId)));

        // Reverse the bank withdrawal that was created when this expense was recorded
        const [originalTx] = await tx
          .select({
            id: bankTransactions.id,
            bankAccountId: bankTransactions.bankAccountId,
            amount: bankTransactions.amount,
          })
          .from(bankTransactions)
          .where(
            and(
              eq(bankTransactions.businessId, ctx.businessId),
              eq(bankTransactions.referenceType, "expense"),
              eq(bankTransactions.referenceId, input.id)
            )
          )
          .limit(1);

        if (originalTx) {
          // Lock the account row before updating
          const [account] = await tx
            .select({ currentBalance: bankAccounts.currentBalance })
            .from(bankAccounts)
            .where(eq(bankAccounts.id, originalTx.bankAccountId))
            .for("update")
            .limit(1);

          if (account) {
            // Add the amount back (reversing the withdrawal)
            const restoredBalance = money.add(account.currentBalance, originalTx.amount);

            await tx
              .update(bankAccounts)
              .set({ currentBalance: restoredBalance, updatedAt: new Date() })
              .where(eq(bankAccounts.id, originalTx.bankAccountId));
          }

          // Remove the bank transaction record
          await tx
            .delete(bankTransactions)
            .where(eq(bankTransactions.id, originalTx.id));
        }
        await releaseStatementMatches(tx, ctx.businessId, {
          expenseIds: [input.id],
          bankTransactionIds: originalTx ? [originalTx.id] : [],
        });
      });

      logAudit(ctx.db, {
        businessId: ctx.businessId,
        userId: ctx.user!.id,
        action: "expense.delete",
        entityType: "expense",
        entityId: input.id,
        metadata: { expenseId: input.id },
        ipAddress: ctx.ipAddress,
        source: ctx.source,
      });

      return { success: true };
    }),

  categories: viewerProcedure.query(async ({ ctx }) => {
    requireCan(ctx.ability, "read", "Expense");
    const result = await ctx.db.selectDistinct({ category: expenses.category })
      .from(expenses)
      .where(and(eq(expenses.businessId, ctx.businessId), isNull(expenses.deletedAt)))
      .orderBy(expenses.category);
    return result.map((r) => r.category).filter(Boolean);
  }),

  summary: viewerProcedure
    .input(z.object({
      from: z.string().datetime().optional(),
      to: z.string().datetime().optional(),
    }))
    .query(async ({ input, ctx }) => {
      requireCan(ctx.ability, "read", "Expense");
      const conditions = [eq(expenses.businessId, ctx.businessId), isNull(expenses.deletedAt)];
      if (input.from) conditions.push(sql`${expenses.expenseDate} >= ${input.from}`);
      if (input.to) conditions.push(sql`${expenses.expenseDate} <= ${input.to}`);

      const result = await ctx.db.select({
        category: expenses.category,
        total: sql<string>`coalesce(sum(${expenses.amount}::numeric), 0)::text`,
        count: sql<number>`count(*)::int`,
      }).from(expenses)
        .where(and(...conditions))
        .groupBy(expenses.category)
        .orderBy(sql`sum(${expenses.amount}::numeric) desc`);

      return result;
    }),
});
