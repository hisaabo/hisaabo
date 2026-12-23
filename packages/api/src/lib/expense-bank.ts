/**
 * expense-bank.ts — the bank side of an expense: which account it is paid from,
 * and the withdrawal that takes the money out. Shared by `expense.create`,
 * `expense.update` and `bankRecon.createExpense`, so an expense moves the bank
 * balance the same way wherever it is entered.
 */

import { and, eq, inArray, sql } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { bankAccounts, bankTransactions, type expenses } from "@hisaabo/db";
import { money } from "@hisaabo/shared";
import type { TenantDatabase } from "../trpc.js";

type Tx = Parameters<Parameters<TenantDatabase["transaction"]>[0]>[0];

// Map payment mode to the bank account type(s) to search for.
// Returns null when no bank debit should be created.
function modeToAccountTypes(mode: string): Array<"cash" | "savings" | "current" | "upi"> | null {
  switch (mode) {
    case "cash":    return ["cash"];
    case "bank":    return ["savings", "current"];
    case "upi":     return ["upi"];
    case "cheque":  return ["savings", "current"];
    default:        return null; // "other" and unknown modes — skip
  }
}

/** The business's account for a payment mode (the default one first), or null. */
export async function accountForMode(tx: Tx, businessId: string, mode: string): Promise<string | null> {
  const accountTypes = modeToAccountTypes(mode);
  if (!accountTypes) return null;
  const [account] = await tx
    .select({ id: bankAccounts.id })
    .from(bankAccounts)
    .where(and(eq(bankAccounts.businessId, businessId), inArray(bankAccounts.accountType, accountTypes)))
    .orderBy(sql`${bankAccounts.isDefault} DESC`, bankAccounts.createdAt)
    .limit(1);
  return account?.id ?? null;
}

/** Take the expense's amount out of `accountId` (locked) and record the withdrawal. */
export async function withdrawForExpense(
  tx: Tx,
  expense: typeof expenses.$inferSelect,
  accountId: string,
): Promise<void> {
  const [account] = await tx
    .select({ currentBalance: bankAccounts.currentBalance })
    .from(bankAccounts)
    .where(and(eq(bankAccounts.id, accountId), eq(bankAccounts.businessId, expense.businessId)))
    .for("update")
    .limit(1);
  if (!account) throw new TRPCError({ code: "NOT_FOUND", message: "Bank account not found" });

  await tx.insert(bankTransactions).values({
    businessId: expense.businessId,
    bankAccountId: accountId,
    type: "withdrawal",
    amount: expense.amount,
    description: `Expense: ${expense.category}${expense.description ? ` — ${expense.description}` : ""}`,
    referenceType: "expense",
    referenceId: expense.id,
    transactionDate: expense.expenseDate,
  });
  await tx.update(bankAccounts)
    .set({ currentBalance: money.sub(account.currentBalance, expense.amount), updatedAt: new Date() })
    .where(eq(bankAccounts.id, accountId));
}
