/**
 * affected-records.ts: finds records left behind by data bugs that are now fixed
 * (docs/affected-records-report.md). It only reads.
 *
 * Everything runs in one READ ONLY transaction, so Postgres itself refuses a write
 * and every check sees the same moment. Nothing here may repair data: a repair
 * needs a person to decide what really happened.
 *
 * Confidence:
 *   "certain"  the stored records contradict each other
 *   "review"   the pattern the bug left, which ordinary use can also produce
 *
 * Rows carry ids, document numbers and amounts, never the names or phone numbers
 * of customers and suppliers.
 */
import { sql, type SQL } from "drizzle-orm";
import type { TenantDatabase } from "@hisaabo/db";

export type Confidence = "certain" | "review";
export type Tx = Parameters<Parameters<TenantDatabase["transaction"]>[0]>[0];

/** A check's query returns: business_id, record_type, record_id, record_no, detail. */
interface Check {
  id: string;
  title: string;
  confidence: Confidence;
  /** What to know before acting on a row. */
  note: string;
  query: SQL;
}

export interface AffectedRecord {
  businessId: string;
  recordType: string;
  recordId: string;
  recordNo: string | null;
  detail: string;
}

export interface CheckResult extends Pick<Check, "id" | "title" | "confidence" | "note"> {
  /** All matching records; `records` may hold fewer (see `limit`). */
  total: number;
  records: AffectedRecord[];
  /** Set when the check could not run: its result is unknown, not clean. */
  error?: string;
}

// Dates are compared as the business sees them (lib/business-date.ts).
const TZ = "Asia/Kolkata";

/** Rows of `table` whose `column` points at a `target` row of another business. */
function foreignReference(table: string, column: string, target: string, recordNo = "NULL"): SQL {
  return sql.raw(`
    SELECT s.business_id, '${table}' AS record_type, s.id AS record_id, ${recordNo}::text AS record_no,
           format('${column} %s belongs to business %s', t.id, t.business_id) AS detail
    FROM ${table} s JOIN ${target} t ON t.id = s.${column}
    WHERE t.business_id <> s.business_id`);
}

/** The same for a child table that has no business_id of its own. */
function foreignChildReference(child: string, parentKey: string, parent: string, column: string, target: string, targetBusiness = "t.business_id"): SQL {
  const join = targetBusiness === "t.business_id"
    ? `JOIN ${target} t ON t.id = c.${column}`
    : `JOIN ${target} t ON t.id = c.${column} JOIN items ti ON ti.id = t.item_id`;
  return sql.raw(`
    SELECT p.business_id, '${child}', c.id, ${parent === "invoices" ? "p.invoice_number" : "p.payment_number"}::text,
           format('${column} %s belongs to business %s', t.id, ${targetBusiness})
    FROM ${child} c JOIN ${parent} p ON p.id = c.${parentKey} ${join}
    WHERE ${targetBusiness} <> p.business_id`);
}

export const CHECKS: readonly Check[] = [
  // ── Payments and bank ─────────────────────────────────────────
  {
    id: "deleted-payment-still-booked",
    title: "Deleted payments that still count towards an invoice or a bank account",
    confidence: "certain",
    note: "Left by editing a payment after it was deleted, or by a delete overlapping an account assignment.",
    query: sql`
      SELECT p.business_id, 'payment' AS record_type, p.id AS record_id, p.payment_number AS record_no,
             format('amount %s, deleted %s; still allocated %s, bank entries %s', p.amount, p.deleted_at::date,
                    COALESCE(a.amount, 0), COALESCE(b.n, 0)) AS detail
      FROM payments p
      LEFT JOIN (SELECT payment_id, SUM(amount) AS amount FROM payment_allocations GROUP BY 1) a ON a.payment_id = p.id
      LEFT JOIN (
        SELECT COALESCE(payment_id, reference_id) AS payment_id, count(*) AS n FROM bank_transactions
        WHERE reference_type = 'payment' OR payment_id IS NOT NULL GROUP BY 1
      ) b ON b.payment_id = p.id
      WHERE p.deleted_at IS NOT NULL AND (a.payment_id IS NOT NULL OR b.payment_id IS NOT NULL)`,
  },
  {
    id: "payment-in-bank-twice",
    title: "Payments with more than one bank entry",
    confidence: "certain",
    note: "Left by two overlapping account assignments. The accounts named hold the money once too often.",
    query: sql`
      SELECT p.business_id, 'payment' AS record_type, p.id AS record_id, p.payment_number AS record_no,
             format('amount %s; %s bank entries, in accounts: %s', p.amount, count(*),
                    string_agg(DISTINCT b.bank_account_id::text, ', ')) AS detail
      FROM payments p JOIN bank_transactions b ON b.reference_id = p.id AND b.reference_type = 'payment'
      GROUP BY p.id HAVING count(*) > 1`,
  },
  {
    id: "payment-without-bank-entry",
    title: "Payments assigned to a bank account that has no entry for them",
    confidence: "review",
    note: "The entry may have been removed together with another record's.",
    query: sql`
      SELECT p.business_id, 'payment' AS record_type, p.id AS record_id, p.payment_number AS record_no,
             format('amount %s, account %s', p.amount, p.bank_account_id) AS detail
      FROM payments p JOIN bank_accounts a ON a.id = p.bank_account_id
      WHERE p.deleted_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM bank_transactions b WHERE b.reference_type = 'payment' AND b.reference_id = p.id)`,
  },
  {
    id: "bank-balance",
    title: "Bank accounts whose balance is not the opening balance plus their entries",
    confidence: "review",
    note: "Editing an account's opening balance also causes this, because the current balance does not follow; the row says when the account was edited.",
    query: sql`
      SELECT a.business_id, 'bank_account' AS record_type, a.id AS record_id, NULL::text AS record_no,
             format('balance %s, expected %s, difference %s; account edited: %s', a.current_balance,
                    a.opening_balance + t.net, a.current_balance - a.opening_balance - t.net,
                    CASE WHEN EXISTS (SELECT 1 FROM audit_log l WHERE l.entity_id = a.id AND l.action = 'bankAccount.update')
                         THEN 'yes' ELSE 'no' END) AS detail
      FROM bank_accounts a
      CROSS JOIN LATERAL (
        SELECT COALESCE(SUM(CASE WHEN b.type = 'withdrawal' THEN -b.amount ELSE b.amount END), 0) AS net,
               COALESCE(SUM(CASE WHEN b.type = 'deposit' THEN b.amount ELSE -b.amount END), 0) AS net_after_restore
        FROM bank_transactions b WHERE b.bank_account_id = a.id
      ) t
      -- A hand-entered "transfer" adds to the balance, but a restore recomputes it as money out: accept both.
      WHERE a.current_balance <> a.opening_balance + t.net
        AND a.current_balance <> a.opening_balance + t.net_after_restore`,
  },

  // ── Invoices ──────────────────────────────────────────────────
  {
    id: "invoice-paid-amount",
    title: "Invoices whose paid amount is not the sum of their payments",
    confidence: "certain",
    note: "Left by deleting a payment twice at once, or by editing a deleted one.",
    query: sql`
      WITH booked AS (
        SELECT x.invoice_id, SUM(x.amount) AS amount FROM (
          SELECT pa.invoice_id, pa.amount FROM payment_allocations pa
          JOIN payments p ON p.id = pa.payment_id AND p.deleted_at IS NULL
          UNION ALL
          -- Older and imported payments have no allocation rows: the full amount is on their invoice.
          SELECT p.invoice_id, p.amount FROM payments p
          WHERE p.deleted_at IS NULL AND p.invoice_id IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM payment_allocations pa WHERE pa.payment_id = p.id)
        ) x GROUP BY 1
      )
      SELECT i.business_id, 'invoice' AS record_type, i.id AS record_id, i.invoice_number AS record_no,
             format('paid amount %s, payments %s, total %s', i.amount_paid, COALESCE(b.amount, 0), i.total_amount) AS detail
      FROM invoices i LEFT JOIN booked b ON b.invoice_id = i.id
      WHERE i.deleted_at IS NULL AND i.amount_paid <> COALESCE(b.amount, 0)`,
  },
  {
    id: "invoice-overpaid",
    title: "Invoices with more paid than their total",
    confidence: "certain",
    note: "Left by lowering or removing shipping after payment. The difference is owed to the party or belongs on another invoice.",
    query: sql`
      SELECT business_id, 'invoice' AS record_type, id AS record_id, invoice_number AS record_no,
             format('total %s, paid %s, over by %s', total_amount, amount_paid, amount_paid - total_amount) AS detail
      FROM invoices WHERE deleted_at IS NULL AND status <> 'cancelled' AND amount_paid > total_amount`,
  },
  {
    id: "invoice-total",
    title: "Invoices whose total does not match their own figures",
    confidence: "review",
    note: "Left by editing only the round-off, charges or discount. Imported invoices can differ because the other software calculated them; the row names the source.",
    query: sql`
      SELECT business_id, 'invoice' AS record_type, id AS record_id, invoice_number AS record_no,
             format('total %s, its figures add up to %s; status %s, source %s', total_amount,
                    subtotal + tax_amount - discount_amount + additional_charges + round_off, status, COALESCE(source, 'app')) AS detail
      FROM invoices
      WHERE deleted_at IS NULL AND status <> 'cancelled' AND document_type = 'invoice'
        AND total_amount <> subtotal + tax_amount - discount_amount + additional_charges + round_off`,
  },
  {
    id: "invoice-status",
    title: "Invoices whose status disagrees with what has been paid",
    confidence: "certain",
    note: "Fully paid but still shown as due (a confirmed store order, or a total lowered to the paid amount), or shown as paid with money outstanding.",
    query: sql`
      SELECT business_id, 'invoice' AS record_type, id AS record_id, invoice_number AS record_no,
             format('status %s, total %s, paid %s', status, total_amount, amount_paid) AS detail
      FROM invoices
      WHERE deleted_at IS NULL AND document_type = 'invoice'
        AND ((amount_paid > 0 AND amount_paid >= total_amount AND status NOT IN ('paid', 'adjusted', 'cancelled'))
          OR (status = 'paid' AND amount_paid < total_amount))`,
  },
  {
    id: "payment-party",
    title: "Payments allocated to another party's invoice",
    confidence: "certain",
    note: "Left by changing the party on an invoice that was already paid. Both parties' balances are off by the amount.",
    query: sql`
      SELECT p.business_id, 'payment' AS record_type, p.id AS record_id, p.payment_number AS record_no,
             format('%s on invoice %s; payment party %s, invoice party %s', pa.amount, i.invoice_number, p.party_id, i.party_id) AS detail
      FROM payment_allocations pa
      JOIN payments p ON p.id = pa.payment_id AND p.deleted_at IS NULL
      JOIN invoices i ON i.id = pa.invoice_id
      WHERE p.party_id <> i.party_id AND p.business_id = i.business_id`,
  },
  {
    id: "cancelled-invoice-with-payments",
    title: "Cancelled or deleted invoices that still hold payments",
    confidence: "certain",
    note: "Left by cancelling a paid store order. The money was received but no longer counts against anything.",
    query: sql`
      SELECT i.business_id, 'invoice' AS record_type, i.id AS record_id, i.invoice_number AS record_no,
             format('%s allocated by payment %s', pa.amount, COALESCE(p.payment_number, p.id::text)) AS detail
      FROM invoices i
      JOIN payment_allocations pa ON pa.invoice_id = i.id
      JOIN payments p ON p.id = pa.payment_id AND p.deleted_at IS NULL
      WHERE i.status = 'cancelled' OR i.deleted_at IS NOT NULL`,
  },

  // ── Store orders ──────────────────────────────────────────────
  {
    id: "cancelled-order-live-invoice",
    title: "Cancelled store orders whose invoice is still live",
    confidence: "certain",
    note: "Left by a confirmation overlapping the cancellation, or by confirming after the invoice was cancelled. The sale is still counted.",
    query: sql`
      SELECT o.business_id, 'store_order' AS record_type, o.id AS record_id, o.order_number AS record_no,
             format('invoice %s is %s, total %s', i.invoice_number, i.status, i.total_amount) AS detail
      FROM store_orders o JOIN invoices i ON i.id = o.invoice_id
      WHERE o.status = 'cancelled' AND i.status <> 'cancelled' AND i.deleted_at IS NULL`,
  },
  {
    id: "live-order-cancelled-invoice",
    title: "Open store orders whose invoice was cancelled or deleted",
    confidence: "review",
    note: "Normal if the invoice was cancelled on purpose: the order then only needs cancelling too.",
    query: sql`
      SELECT o.business_id, 'store_order' AS record_type, o.id AS record_id, o.order_number AS record_no,
             format('order is %s, invoice %s is cancelled', o.status, i.invoice_number) AS detail
      FROM store_orders o JOIN invoices i ON i.id = o.invoice_id
      WHERE o.status <> 'cancelled' AND (i.status = 'cancelled' OR i.deleted_at IS NOT NULL)`,
  },
  {
    id: "stock-returned-twice",
    title: "Store orders that may have returned their stock twice",
    confidence: "review",
    note: "The invoice was cancelled first and the order later. Before the fix the second step added the quantities again; an order cancelled after you installed the fix is fine. Count the items before adjusting.",
    query: sql`
      SELECT o.business_id, 'store_order' AS record_type, o.id AS record_id, o.order_number AS record_no,
             format('invoice %s cancelled %s, order cancelled %s; %s', i.invoice_number,
                    to_char(l.at AT TIME ZONE ${sql.raw(`'${TZ}'`)}, 'YYYY-MM-DD HH24:MI'),
                    to_char(o.cancelled_at AT TIME ZONE ${sql.raw(`'${TZ}'`)}, 'YYYY-MM-DD HH24:MI'),
                    (SELECT string_agg(format('%s x %s', ii.item_name, trim_scale(ii.quantity * COALESCE(ii.conversion_factor, 1))), ', ' ORDER BY ii.sort_order)
                     FROM invoice_items ii WHERE ii.invoice_id = i.id AND ii.item_id IS NOT NULL)) AS detail
      FROM store_orders o
      JOIN invoices i ON i.id = o.invoice_id
      JOIN LATERAL (
        SELECT min(a.created_at) AS at FROM audit_log a
        WHERE a.entity_id = i.id AND a.business_id = o.business_id
          AND (a.action IN ('invoice.delete', 'eInvoice.cancel')
            OR (a.action = 'invoice.updateStatus' AND a.metadata LIKE '%"toStatus":"cancelled"%'))
      ) l ON l.at < o.cancelled_at
      WHERE o.status = 'cancelled'
        AND EXISTS (SELECT 1 FROM invoice_items ii WHERE ii.invoice_id = i.id AND ii.item_id IS NOT NULL)`,
  },

  // ── Expenses and bank reconciliation ──────────────────────────
  {
    id: "deleted-expense-still-withdrawn",
    title: "Deleted expenses whose money is still taken out of the bank",
    confidence: "certain",
    note: "Left by editing an expense after it was deleted. The account is short by the amount.",
    query: sql`
      SELECT e.business_id, 'expense' AS record_type, e.id AS record_id, NULL::text AS record_no,
             format('%s withdrawn from account %s, expense deleted %s', b.amount, b.bank_account_id, e.deleted_at::date) AS detail
      FROM expenses e JOIN bank_transactions b ON b.reference_id = e.id AND b.reference_type IN ('expense', 'gateway_charge')
      WHERE e.deleted_at IS NOT NULL`,
  },
  {
    id: "expense-withdrawn-twice",
    title: "Expenses withdrawn from the bank more than once",
    confidence: "certain",
    note: "The accounts named are short by the extra entries.",
    query: sql`
      SELECT e.business_id, 'expense' AS record_type, e.id AS record_id, NULL::text AS record_no,
             format('amount %s; %s withdrawals, from accounts: %s', e.amount, count(*),
                    string_agg(DISTINCT b.bank_account_id::text, ', ')) AS detail
      FROM expenses e JOIN bank_transactions b ON b.reference_id = e.id AND b.reference_type IN ('expense', 'gateway_charge')
      WHERE e.deleted_at IS NULL GROUP BY e.id HAVING count(*) > 1`,
  },
  {
    id: "expense-other-account",
    title: "Expenses withdrawn from a different account than the one they name",
    confidence: "review",
    note: "Left by editing an expense, which moved the withdrawal to the default account. Changing the payment mode of an expense also does this.",
    query: sql`
      SELECT e.business_id, 'expense' AS record_type, e.id AS record_id, NULL::text AS record_no,
             format('%s taken from account %s, expense names %s', b.amount, b.bank_account_id, e.bank_account_id) AS detail
      FROM expenses e JOIN bank_transactions b ON b.reference_id = e.id AND b.reference_type = 'expense'
      WHERE e.deleted_at IS NULL AND e.bank_account_id <> b.bank_account_id`,
  },
  {
    id: "statement-expense-not-withdrawn",
    title: "Expenses created from a bank statement that never left the bank account",
    confidence: "review",
    note: "The account shows too much money, unless someone entered the withdrawal by hand.",
    query: sql`
      SELECT e.business_id, 'expense' AS record_type, e.id AS record_id, NULL::text AS record_no,
             format('%s on %s, statement account %s, line %s', e.amount,
                    (e.expense_date AT TIME ZONE ${sql.raw(`'${TZ}'`)})::date, s.bank_account_id, l.line_number) AS detail
      FROM bank_statement_lines l
      JOIN bank_statement_imports s ON s.id = l.import_id
      JOIN expenses e ON e.id = l.matched_expense_id AND e.deleted_at IS NULL
      WHERE l.match_status = 'created'
        AND NOT EXISTS (SELECT 1 FROM bank_transactions b
                        WHERE b.reference_id = e.id AND b.reference_type IN ('expense', 'gateway_charge'))`,
  },
  {
    id: "statement-expense-duplicate",
    title: "Expenses that look like a second copy of one created from a bank statement",
    confidence: "review",
    note: "Same amount, category and date, entered within a minute, and matched to no statement line: the trace of a double click.",
    query: sql`
      SELECT d.business_id, 'expense' AS record_type, d.id AS record_id, NULL::text AS record_no,
             format('%s on %s, looks like a copy of expense %s', d.amount,
                    (d.expense_date AT TIME ZONE ${sql.raw(`'${TZ}'`)})::date, min(e.id::text)) AS detail
      FROM bank_statement_lines l
      JOIN expenses e ON e.id = l.matched_expense_id AND e.deleted_at IS NULL
      JOIN expenses d ON d.business_id = e.business_id AND d.id <> e.id AND d.deleted_at IS NULL
        AND d.amount = e.amount AND d.category = e.category AND d.expense_date = e.expense_date
        AND d.created_at BETWEEN e.created_at - interval '1 minute' AND e.created_at + interval '1 minute'
      WHERE l.match_status = 'created'
        AND NOT EXISTS (SELECT 1 FROM bank_statement_lines x WHERE x.matched_expense_id = d.id)
      GROUP BY d.id`,
  },
  {
    id: "statement-match-gone",
    title: "Statement lines matched to a record that is deleted, missing or another business's",
    confidence: "certain",
    note: "The reconciliation counts the line as explained when it is not. Editing a payment or expense replaces its bank entry, so a line matched to that entry shows here too: match it again.",
    query: sql`
      SELECT l.business_id, 'bank_statement_line' AS record_type, l.id AS record_id, l.line_number::text AS record_no,
             format('import %s, debit %s, credit %s; %s', l.import_id, l.debit, l.credit, concat_ws(', ',
               CASE WHEN l.matched_payment_id IS NOT NULL AND p.id IS NULL THEN format('payment %s', l.matched_payment_id) END,
               CASE WHEN l.matched_expense_id IS NOT NULL AND e.id IS NULL THEN format('expense %s', l.matched_expense_id) END,
               CASE WHEN l.matched_bank_transaction_id IS NOT NULL AND b.id IS NULL
                    THEN format('bank entry %s', l.matched_bank_transaction_id) END)) AS detail
      FROM bank_statement_lines l
      LEFT JOIN payments p ON p.id = l.matched_payment_id AND p.business_id = l.business_id AND p.deleted_at IS NULL
      LEFT JOIN expenses e ON e.id = l.matched_expense_id AND e.business_id = l.business_id AND e.deleted_at IS NULL
      LEFT JOIN bank_transactions b ON b.id = l.matched_bank_transaction_id AND b.business_id = l.business_id
      WHERE (l.matched_payment_id IS NOT NULL AND p.id IS NULL)
         OR (l.matched_expense_id IS NOT NULL AND e.id IS NULL)
         OR (l.matched_bank_transaction_id IS NOT NULL AND b.id IS NULL)`,
  },
  {
    id: "statement-match-shared",
    title: "Records matched to more than one statement line",
    confidence: "certain",
    note: "One record explains one movement of money, so all but one of these lines is really unexplained.",
    query: sql`
      SELECT m.business_id, m.record_type, m.record_id, NULL::text AS record_no,
             format('matched to %s lines: %s', count(*), string_agg(m.line_id::text, ', ' ORDER BY m.line_id)) AS detail
      FROM (
        SELECT business_id, id AS line_id, 'payment' AS record_type, matched_payment_id AS record_id FROM bank_statement_lines
        UNION ALL SELECT business_id, id, 'expense', matched_expense_id FROM bank_statement_lines
        UNION ALL SELECT business_id, id, 'bank_transaction', matched_bank_transaction_id FROM bank_statement_lines
      ) m WHERE m.record_id IS NOT NULL
      GROUP BY m.business_id, m.record_type, m.record_id HAVING count(*) > 1`,
  },

  // ── Input tax credit and journals ─────────────────────────────
  {
    id: "itc-differs-from-invoice",
    title: "Input tax credit that does not match its purchase invoice",
    confidence: "certain",
    note: "Left by editing a purchase invoice. If the period is already filed, take the difference to whoever files your returns.",
    query: sql`
      SELECT c.business_id, 'itc_entry' AS record_type, c.id AS record_id, i.invoice_number AS record_no,
             format('credit %s in %s, invoice GST %s in %s', c.cgst + c.sgst + c.igst, c.return_period, i.tax_amount,
                    to_char(i.invoice_date AT TIME ZONE ${sql.raw(`'${TZ}'`)}, 'YYYY-MM')) AS detail
      FROM itc_ledger_entries c JOIN invoices i ON i.id = c.invoice_id
      WHERE c.status <> 'reversed' AND i.type = 'purchase' AND i.document_type = 'invoice'
        AND i.status <> 'cancelled' AND i.deleted_at IS NULL
        AND (c.cgst + c.sgst + c.igst <> i.tax_amount
          OR c.return_period <> to_char(i.invoice_date AT TIME ZONE ${sql.raw(`'${TZ}'`)}, 'YYYY-MM'))`,
  },
  {
    id: "itc-missing",
    title: "Purchase invoices with GST but no input tax credit",
    confidence: "review",
    note: "Left by recurring purchases and by adding GST in an edit. Normal for purchases made while on the composition scheme. Imported purchases never have an entry and are not listed.",
    query: sql`
      SELECT i.business_id, 'invoice' AS record_type, i.id AS record_id, i.invoice_number AS record_no,
             format('GST %s, dated %s, %s', i.tax_amount, (i.invoice_date AT TIME ZONE ${sql.raw(`'${TZ}'`)})::date,
                    COALESCE(i.source, 'entered in the app')) AS detail
      FROM invoices i JOIN businesses z ON z.id = i.business_id
      WHERE i.type = 'purchase' AND i.document_type = 'invoice' AND i.tax_amount > 0
        AND i.status <> 'cancelled' AND i.deleted_at IS NULL
        AND (i.source IS NULL OR i.source = 'recurring')
        AND z.gst_registration_type <> 'composition'
        AND NOT EXISTS (SELECT 1 FROM itc_ledger_entries c WHERE c.invoice_id = i.id)`,
  },
  {
    id: "itc-of-cancelled-invoice",
    title: "Input tax credit still held for a cancelled or deleted purchase",
    confidence: "certain",
    note: "Left by blocking or unblocking the credit while the invoice was being cancelled.",
    query: sql`
      SELECT c.business_id, 'itc_entry' AS record_type, c.id AS record_id, i.invoice_number AS record_no,
             format('%s in %s, %s', c.cgst + c.sgst + c.igst, c.return_period, c.status) AS detail
      FROM itc_ledger_entries c JOIN invoices i ON i.id = c.invoice_id
      WHERE c.status <> 'reversed' AND i.document_type = 'invoice' AND (i.status = 'cancelled' OR i.deleted_at IS NOT NULL)`,
  },
  {
    id: "itc-overused",
    title: "Return periods that used more input tax credit than is available",
    confidence: "review",
    note: "Follows from credit that was too high when it was used, but also from blocking credit afterwards.",
    query: sql`
      SELECT u.business_id, 'itc_utilization' AS record_type, u.id AS record_id, u.return_period AS record_no,
             format('CGST used %s of %s, SGST %s of %s, IGST %s of %s', u.cgst_utilized, a.cgst, u.sgst_utilized, a.sgst, x.igst, a.igst) AS detail
      FROM itc_utilizations u
      CROSS JOIN LATERAL (SELECT u.igst_utilized_against_cgst + u.igst_utilized_against_sgst + u.igst_utilized_against_igst AS igst) x
      CROSS JOIN LATERAL (
        SELECT COALESCE(SUM(c.cgst), 0) AS cgst, COALESCE(SUM(c.sgst), 0) AS sgst, COALESCE(SUM(c.igst), 0) AS igst
        FROM itc_ledger_entries c
        WHERE c.business_id = u.business_id AND c.return_period = u.return_period AND c.status = 'available'
      ) a
      WHERE u.cgst_utilized > a.cgst OR u.sgst_utilized > a.sgst OR x.igst > a.igst`,
  },
  {
    id: "journal-unbalanced",
    title: "Journal entries whose debits and credits differ",
    confidence: "certain",
    note: "The trial balance is out by the same amount.",
    query: sql`
      SELECT j.business_id, 'journal_entry' AS record_type, j.id AS record_id, j.entry_number AS record_no,
             format('debit %s, credit %s, %s%s', SUM(l.debit), SUM(l.credit), j.source, CASE WHEN j.is_voided THEN ', voided' ELSE '' END) AS detail
      FROM journal_entries j JOIN journal_entry_lines l ON l.journal_entry_id = j.id
      GROUP BY j.id HAVING SUM(l.debit) <> SUM(l.credit)`,
  },

  // ── Recurring invoices ────────────────────────────────────────
  {
    id: "recurring-over-limit",
    title: "Recurring schedules that billed more often than their maximum",
    confidence: "review",
    note: "Normal if the maximum was lowered later. Otherwise the last invoices should not exist.",
    query: sql`
      SELECT t.business_id, 'recurring_template' AS record_type, t.id AS record_id, NULL::text AS record_no,
             format('maximum %s, billed %s; latest invoices: %s', t.max_runs, count(*),
                    array_to_string((array_agg(COALESCE(i.invoice_number, 'deleted') ORDER BY r.executed_at DESC))[1:(count(*) - t.max_runs)::int], ', ')) AS detail
      FROM recurring_invoice_templates t
      JOIN recurring_invoice_runs r ON r.template_id = t.id AND r.status = 'success'
      LEFT JOIN invoices i ON i.id = r.invoice_id
      WHERE t.max_runs > 0
      GROUP BY t.id HAVING count(*) > t.max_runs`,
  },
  {
    id: "recurring-after-end",
    title: "Recurring invoices billed after the schedule's end date",
    confidence: "review",
    note: "Normal if the end date was brought forward later.",
    query: sql`
      SELECT r.business_id, 'invoice' AS record_type, i.id AS record_id, i.invoice_number AS record_no,
             format('due %s, schedule %s ended %s, total %s', (r.scheduled_for AT TIME ZONE ${sql.raw(`'${TZ}'`)})::date, t.id,
                    (t.end_date AT TIME ZONE ${sql.raw(`'${TZ}'`)})::date, i.total_amount) AS detail
      FROM recurring_invoice_runs r
      JOIN recurring_invoice_templates t ON t.id = r.template_id
      JOIN invoices i ON i.id = r.invoice_id AND i.deleted_at IS NULL AND i.status <> 'cancelled'
      WHERE r.status = 'success'
        AND (r.scheduled_for AT TIME ZONE ${sql.raw(`'${TZ}'`)})::date > (t.end_date AT TIME ZONE ${sql.raw(`'${TZ}'`)})::date`,
  },

  // ── Records that cross businesses ─────────────────────────────
  {
    id: "cross-business-reference",
    title: "Records that refer to another business's records",
    confidence: "certain",
    note: "For invoice lines and stock adjustments, the other business's stock was moved as well. If the two businesses belong to different organisations, treat it as a possible data exposure.",
    query: sql.join([
      foreignReference("invoices", "party_id", "parties", "s.invoice_number"),
      foreignReference("invoices", "reference_document_id", "invoices", "s.invoice_number"),
      foreignReference("payments", "party_id", "parties", "s.payment_number"),
      foreignReference("payments", "bank_account_id", "bank_accounts", "s.payment_number"),
      foreignReference("expenses", "bank_account_id", "bank_accounts"),
      foreignReference("bank_transactions", "bank_account_id", "bank_accounts"),
      foreignReference("bank_statement_imports", "bank_account_id", "bank_accounts"),
      foreignReference("bank_categorization_rules", "party_id", "parties"),
      foreignReference("bank_categorization_rules", "bank_account_id", "bank_accounts"),
      foreignReference("shipments", "party_id", "parties"),
      foreignReference("shipments", "invoice_id", "invoices"),
      foreignReference("store_orders", "invoice_id", "invoices", "s.order_number"),
      foreignReference("stock_adjustments", "item_id", "items"),
      foreignReference("sales_targets", "item_id", "items"),
      foreignReference("chart_of_accounts", "parent_id", "chart_of_accounts"),
      foreignReference("recurring_invoice_templates", "party_id", "parties"),
      foreignChildReference("invoice_items", "invoice_id", "invoices", "item_id", "items"),
      foreignChildReference("invoice_items", "invoice_id", "invoices", "variant_id", "item_variants", "ti.business_id"),
      foreignChildReference("payment_allocations", "payment_id", "payments", "invoice_id", "invoices"),
      sql`
        SELECT s.business_id, 'stock_adjustments', s.id, NULL::text, format('variant_id %s belongs to business %s', v.id, i.business_id)
        FROM stock_adjustments s JOIN item_variants v ON v.id = s.variant_id JOIN items i ON i.id = v.item_id
        WHERE i.business_id <> s.business_id`,
      // The lines are JSON: ids are compared as text, so a malformed one is skipped, not an error.
      sql`
        SELECT t.business_id, 'recurring_invoice_templates', t.id, NULL::text, format('line item %s belongs to business %s', i.id, i.business_id)
        FROM recurring_invoice_templates t
        CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(t.line_items) = 'array' THEN t.line_items ELSE '[]' END) li
        LEFT JOIN item_variants v ON v.id::text = li->>'variantId'
        JOIN items i ON i.id::text = li->>'itemId' OR i.id = v.item_id
        WHERE i.business_id <> t.business_id`,
    ], sql` UNION ALL `),
  },
  {
    id: "bank-entry-reference",
    title: "Bank entries whose payment or expense is missing or another business's",
    confidence: "certain",
    note: "Such an entry could be typed in by hand before the fix. Deleting the other record would then have reversed this one.",
    query: sql`
      SELECT b.business_id, 'bank_transaction' AS record_type, b.id AS record_id, NULL::text AS record_no,
             format('%s %s in account %s; refers to %s %s, %s', b.type, b.amount, b.bank_account_id, b.reference_type,
                    COALESCE(b.reference_id::text, '(none)'),
                    CASE WHEN COALESCE(p.business_id, e.business_id) IS NULL THEN 'which does not exist'
                         ELSE format('of business %s', COALESCE(p.business_id, e.business_id)) END) AS detail
      FROM bank_transactions b
      LEFT JOIN payments p ON b.reference_type = 'payment' AND p.id = b.reference_id
      LEFT JOIN expenses e ON b.reference_type IN ('expense', 'gateway_charge') AND e.id = b.reference_id
      WHERE b.reference_type IN ('payment', 'expense', 'gateway_charge')
        AND COALESCE(p.business_id, e.business_id) IS DISTINCT FROM b.business_id`,
  },
];

/** Runs `fn` on one consistent snapshot in which Postgres refuses every write. */
export function inReadOnlySnapshot<T>(
  db: TenantDatabase,
  fn: (tx: Tx) => Promise<T>,
  statementTimeoutSeconds = 120,
): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config('statement_timeout', ${`${statementTimeoutSeconds}s`}, true)`);
    return fn(tx);
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}

export interface FindOptions {
  businessId?: string;
  /** Most records returned per check (`total` is always complete). Default: all. */
  limit?: number;
  statementTimeoutSeconds?: number;
}

/** The driver's own message: drizzle's wrapper repeats the whole query. */
export function errorMessage(err: unknown): string {
  const cause = err instanceof Error && err.cause instanceof Error ? err.cause : err;
  return cause instanceof Error ? cause.message || cause.name : String(cause);
}

/** Runs every check on one database. A check that fails carries `error`; the others still run. */
export function findAffectedRecords(db: TenantDatabase, opts: FindOptions = {}): Promise<CheckResult[]> {
  return inReadOnlySnapshot(db, async (tx) => {
    const results: CheckResult[] = [];
    for (const { query, ...check } of CHECKS) {
      try {
        // A savepoint, so a failed check does not abort the ones after it.
        const rows = await tx.transaction((sp) => sp.execute<{
          business_id: string; record_type: string; record_id: string; record_no: string | null; detail: string; total: number;
        }>(sql`
          SELECT f.*, count(*) OVER ()::int AS total FROM (${query}) f
          ${opts.businessId ? sql`WHERE f.business_id = ${opts.businessId}::uuid` : sql``}
          ORDER BY f.business_id, f.record_type, f.record_no, f.record_id, f.detail
          ${opts.limit === undefined ? sql`` : sql`LIMIT ${opts.limit}`}`));
        results.push({
          ...check,
          total: rows[0]?.total ?? 0,
          records: rows.map((r) => ({
            businessId: r.business_id, recordType: r.record_type, recordId: r.record_id, recordNo: r.record_no, detail: r.detail,
          })),
        });
      } catch (err) {
        results.push({ ...check, total: 0, records: [], error: errorMessage(err) });
      }
    }
    return results;
  }, opts.statementTimeoutSeconds);
}
