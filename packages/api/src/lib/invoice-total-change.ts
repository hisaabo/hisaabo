/**
 * invoice-total-change.ts: what must hold when an existing invoice's total
 * changes (line, charge, discount or round-off edits, shipment cost sync).
 *
 * The caller holds the invoice row lock. Payments keep `amount_paid` and the
 * status in step when money moves; these helpers do the same when the total
 * moves instead.
 */

import { TRPCError } from "@trpc/server";
import { money, type InvoiceStatusValue } from "@hisaabo/shared";

/**
 * Refuse a change that lowers the total below what has already been paid. A
 * change that does not lower it always passes, so a document that is already
 * overpaid can still be corrected upwards.
 */
export function assertTotalCoversPaid(oldTotal: string, newTotal: string, amountPaid: string): void {
  if (money.compare(newTotal, amountPaid) < 0 && money.compare(newTotal, oldTotal) < 0) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "Invoice total cannot be less than the amount already paid" });
  }
}

/** "paid" once payments cover the new total; otherwise the status is left alone. */
export function statusAfterTotalChange(
  status: InvoiceStatusValue,
  newTotal: string,
  amountPaid: string,
): InvoiceStatusValue {
  if (status === "cancelled") return status;
  return money.isPositive(amountPaid) && money.compare(amountPaid, newTotal) >= 0 ? "paid" : status;
}
