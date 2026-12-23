/**
 * ownership.ts — is an id sent by a client a record of the caller's own business?
 *
 * One database holds many businesses (and, self-hosted, possibly several
 * organisations), so every id a request stores or acts on is checked here first:
 * a stored foreign id would later be joined back and shown, or have its stock moved.
 * These are ownership checks, not active-state checks: soft-deleted rows pass, so
 * historical documents can still be edited and replayed.
 */

import { and, eq, inArray, type SQL } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { chartOfAccounts, bankAccounts, invoices, items, itemVariants, parties } from "@hisaabo/db";
import type { TenantDatabase } from "../trpc.js";

type Db = Pick<TenantDatabase, "select">;
type OwnedTable = typeof parties | typeof invoices | typeof items | typeof bankAccounts | typeof chartOfAccounts;

async function assertOwned(db: Db, table: OwnedTable, businessId: string, id: string | null | undefined, message: string) {
  if (!id) return;
  const [row] = await db.select({ id: table.id }).from(table)
    .where(and(eq(table.id, id), eq(table.businessId, businessId)) as SQL)
    .limit(1);
  if (!row) throw new TRPCError({ code: "BAD_REQUEST", message });
}

type Id = string | null | undefined;
export const assertPartyOwned = (db: Db, businessId: string, id: Id) =>
  assertOwned(db, parties, businessId, id, "Party not found in this business");
export const assertInvoiceOwned = (db: Db, businessId: string, id: Id, message = "Invoice not found in this business") =>
  assertOwned(db, invoices, businessId, id, message);
export const assertItemOwned = (db: Db, businessId: string, id: Id) =>
  assertOwned(db, items, businessId, id, "Item not found in this business");
export const assertBankAccountOwned = (db: Db, businessId: string, id: Id) =>
  assertOwned(db, bankAccounts, businessId, id, "Bank account not found");
export const assertLedgerAccountOwned = (db: Db, businessId: string, id: Id) =>
  assertOwned(db, chartOfAccounts, businessId, id, "Account not found in this business");

/** Every item and variant named by the lines belongs to the business. */
export async function assertLineItemsOwned(
  db: Db,
  businessId: string,
  lines: ReadonlyArray<{ itemId?: string | null; variantId?: string | null }>,
): Promise<void> {
  const idsOf = (key: "itemId" | "variantId") =>
    [...new Set(lines.map((li) => li[key]).filter((id): id is string => Boolean(id)))];

  const itemIds = idsOf("itemId");
  if (itemIds.length > 0) {
    const owned = await db.select({ id: items.id }).from(items)
      .where(and(inArray(items.id, itemIds), eq(items.businessId, businessId)));
    if (owned.length !== itemIds.length) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "One or more items do not belong to this business" });
    }
  }
  const variantIds = idsOf("variantId");
  if (variantIds.length > 0) {
    const owned = await db.select({ id: itemVariants.id }).from(itemVariants)
      .innerJoin(items, eq(items.id, itemVariants.itemId))
      .where(and(inArray(itemVariants.id, variantIds), eq(items.businessId, businessId)));
    if (owned.length !== variantIds.length) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "One or more variants do not belong to this business" });
    }
  }
}
