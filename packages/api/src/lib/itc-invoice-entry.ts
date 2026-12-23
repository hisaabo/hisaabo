/**
 * itc-invoice-entry.ts — the input tax credit entry of a purchase INVOICE.
 *
 * Every path that creates one (invoice.create, the recurring generator) records
 * the entry here, and invoice.update brings it back in step with the saved
 * document. Purchase-side reversals have their own entry (itc-reversal-entries.ts).
 * Composition-scheme businesses get no ITC entries.
 */

import { and, eq, ne } from "drizzle-orm";
import { businesses, itcLedgerEntries, parties, type invoices } from "@hisaabo/db";
import { money, splitDocumentGst } from "@hisaabo/shared";
import type { TenantDatabase } from "../trpc.js";
import { isIntraStateSupply } from "./gst-split.js";
import { gstReturnPeriodOf } from "./gst-period.js";

type Tx = Pick<TenantDatabase, "select" | "insert" | "update">;
type PurchaseInvoice = Pick<
  typeof invoices.$inferSelect,
  "id" | "businessId" | "partyId" | "type" | "documentType" | "invoiceDate" | "taxAmount" | "isReverseCharge"
>;

/** Period and CGST/SGST/IGST of the invoice's credit; null for a composition-scheme business. */
async function creditOf(tx: Tx, invoice: PurchaseInvoice, lineTaxes: string[]) {
  const [biz] = await tx.select({
    gstRegistrationType: businesses.gstRegistrationType,
    gstin: businesses.gstin,
    stateCode: businesses.stateCode,
    state: businesses.state,
  }).from(businesses).where(eq(businesses.id, invoice.businessId)).limit(1);
  if (!biz || biz.gstRegistrationType === "composition") return null;

  const [party] = await tx.select({ gstin: parties.gstin, stateCode: parties.stateCode, state: parties.state })
    .from(parties)
    .where(and(eq(parties.id, invoice.partyId), eq(parties.businessId, invoice.businessId)))
    .limit(1);
  if (!party) return null;

  // The same intra-state test GSTR-3B uses (state codes, then names), and the one
  // CGST/SGST split (per line, odd paisa to CGST) shared with the ledger and returns.
  const intra = isIntraStateSupply(biz, party);
  const [cgst, sgst] = intra ? splitDocumentGst(invoice.taxAmount, lineTaxes) : ["0", "0"];
  return {
    returnPeriod: gstReturnPeriodOf(invoice.invoiceDate),
    cgst,
    sgst,
    igst: intra ? "0" : money.add(invoice.taxAmount, "0"),
    isReverseCharge: invoice.isReverseCharge ?? false,
  };
}

/** Write the entry of a just-created purchase invoice. No-op for anything else, or without GST. */
export async function recordPurchaseInvoiceItc(tx: Tx, invoice: PurchaseInvoice, lineTaxes: string[]): Promise<void> {
  if (invoice.type !== "purchase" || invoice.documentType !== "invoice" || !money.isPositive(invoice.taxAmount)) return;
  const credit = await creditOf(tx, invoice, lineTaxes);
  if (!credit) return;
  await tx.insert(itcLedgerEntries).values({
    businessId: invoice.businessId,
    invoiceId: invoice.id,
    status: "available",
    cess: "0",
    ...credit,
  });
}

/**
 * Bring the entry in step with an edited purchase invoice: amounts, period and the
 * CGST/SGST/IGST split follow the saved document; a blocked entry stays blocked.
 * An invoice that carried GST but has no entry was booked outside ITC tracking
 * (an import, or while on the composition scheme) and is left that way.
 */
export async function syncPurchaseInvoiceItc(
  tx: Tx,
  invoice: PurchaseInvoice,
  lineTaxes: string[],
  previousTax: string,
): Promise<void> {
  if (invoice.type !== "purchase" || invoice.documentType !== "invoice") return;
  const entryIs = and(
    eq(itcLedgerEntries.businessId, invoice.businessId),
    eq(itcLedgerEntries.invoiceId, invoice.id),
    ne(itcLedgerEntries.status, "reversed"),
  );
  const [entry] = await tx.select({ id: itcLedgerEntries.id }).from(itcLedgerEntries).where(entryIs).limit(1);
  if (!entry) {
    if (!money.isPositive(previousTax)) await recordPurchaseInvoiceItc(tx, invoice, lineTaxes);
    return;
  }
  const credit = await creditOf(tx, invoice, lineTaxes);
  if (!credit) return;
  await tx.update(itcLedgerEntries).set({ ...credit, updatedAt: new Date() }).where(entryIs);
}
