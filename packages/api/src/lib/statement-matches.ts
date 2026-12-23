/**
 * statement-matches.ts — keep bank statement lines in step with the records they
 * are matched to.
 */

import { and, eq, inArray, or, sql } from "drizzle-orm";
import { bankStatementImports, bankStatementLines } from "@hisaabo/db";
import type { TenantDatabase } from "../trpc.js";

type Db = Pick<TenantDatabase, "select" | "update">;

/** Recount an import's lines after a match changed. */
export async function updateImportCounts(db: Db, importId: string): Promise<void> {
  const [counts] = await db
    .select({
      total: sql<number>`count(*)::int`,
      matched: sql<number>`SUM(CASE WHEN match_status IN ('auto_matched','manual_matched','created') THEN 1 ELSE 0 END)::int`,
      unmatched: sql<number>`SUM(CASE WHEN match_status = 'unmatched' THEN 1 ELSE 0 END)::int`,
    })
    .from(bankStatementLines)
    .where(eq(bankStatementLines.importId, importId));

  if (counts) {
    await db
      .update(bankStatementImports)
      .set({
        totalLines: counts.total,
        matchedLines: counts.matched ?? 0,
        unmatchedLines: counts.unmatched ?? 0,
        updatedAt: new Date(),
      })
      .where(eq(bankStatementImports.id, importId));
  }
}

/**
 * Put the statement lines matched to records that are being deleted back to
 * "unmatched", so the reconciliation never counts a line as explained by a
 * record that no longer exists. Call it in the deleting transaction.
 */
export async function releaseStatementMatches(
  tx: Db,
  businessId: string,
  deleted: { paymentIds?: string[]; expenseIds?: string[]; bankTransactionIds?: string[] },
): Promise<void> {
  const { paymentIds = [], expenseIds = [], bankTransactionIds = [] } = deleted;
  const targets = [
    paymentIds.length > 0 ? inArray(bankStatementLines.matchedPaymentId, paymentIds) : undefined,
    expenseIds.length > 0 ? inArray(bankStatementLines.matchedExpenseId, expenseIds) : undefined,
    bankTransactionIds.length > 0 ? inArray(bankStatementLines.matchedBankTransactionId, bankTransactionIds) : undefined,
  ].filter((c) => c !== undefined);
  if (targets.length === 0) return;

  const released = await tx
    .update(bankStatementLines)
    .set({
      // a line the user chose to ignore stays ignored
      matchStatus: sql`CASE WHEN ${bankStatementLines.matchStatus} = 'ignored' THEN ${bankStatementLines.matchStatus} ELSE 'unmatched'::bank_statement_match_status END`,
      matchConfidence: null,
      matchedPaymentId: null,
      matchedExpenseId: null,
      matchedBankTransactionId: null,
    })
    .where(and(eq(bankStatementLines.businessId, businessId), or(...targets)))
    .returning({ importId: bankStatementLines.importId });

  for (const importId of [...new Set(released.map((r) => r.importId))].sort()) {
    await updateImportCounts(tx, importId);
  }
}
