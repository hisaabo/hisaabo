/**
 * Pure unit tests for matchStatementLines (no database): how records are picked by amount.
 * The end-to-end flow through bankRecon.confirmMapping is covered in integration/bank-reconciliation.test.ts.
 */

import { describe, it, expect } from "vitest";
import { matchStatementLines, type BankTransaction, type Expense, type Payment } from "../lib/bank-reconciliation.js";
import type { ParsedStatementLine } from "../lib/csv-parser.js";

const day = (d: number) => new Date(Date.UTC(2026, 3, d));

function credit(lineNumber: number, amount: string, over: Partial<ParsedStatementLine> = {}): ParsedStatementLine {
  return { lineNumber, transactionDate: day(10), narration: "", debit: "0.00", credit: amount, rawData: {}, ...over };
}
const debit = (lineNumber: number, amount: string, over: Partial<ParsedStatementLine> = {}) =>
  credit(lineNumber, "0.00", { debit: amount, ...over });
const payment = (id: string, amount: string, d = 10, referenceNumber: string | null = null): Payment =>
  ({ id, amount, paymentDate: day(d), referenceNumber, mode: "bank" });
const expense = (id: string, amount: string, d = 10): Expense => ({ id, amount, expenseDate: day(d) });
const txn = (id: string, amount: string, d = 10): BankTransaction => ({ id, amount, transactionDate: day(d) });

const ids = (r: ReturnType<typeof matchStatementLines>) => r.map((m) => m.matchedId);

describe("matchStatementLines: picking records by amount", () => {
  it("accepts one paisa either way and nothing further", () => {
    for (const [amount, id] of [["99.99", "p"], ["100.00", "p"], ["100.01", "p"], ["99.98", null], ["100.02", null]] as const) {
      expect(ids(matchStatementLines([credit(1, "100.00")], [payment("p", amount)], [], []))).toEqual([id]);
    }
  });

  it("takes the first record in the given order, not the closest amount", () => {
    const records = [payment("above", "100.01"), payment("exact", "100.00"), payment("below", "99.99")];
    const lines = [1, 2, 3, 4].map((n) => credit(n, "100.00"));
    expect(ids(matchStatementLines(lines, records, [], []))).toEqual(["above", "exact", "below", null]);
  });

  it("a stronger tier wins over an earlier record", () => {
    const records = [payment("week", "100.00", 16), payment("near", "100.00", 11), payment("ref", "100.00", 10, "utr 1")];
    const [m] = matchStatementLines([credit(1, "100.00", { referenceNumber: "UTR1" })], records, [], []);
    expect(m).toMatchObject({ matchedId: "ref", confidence: 1 });
  });

  it("credits match payments, debits match expenses, both match bank transactions", () => {
    const lines = [credit(1, "50.00"), debit(2, "50.00"), credit(3, "70.00"), debit(4, "70.00")];
    const r = matchStatementLines(lines, [payment("p", "50.00")], [expense("e", "50.00")], [txn("t1", "70.00"), txn("t2", "70.00")]);
    expect(ids(r)).toEqual(["p", "e", "t1", "t2"]);
  });

  it("garbage amounts terminate and match nothing they should not", () => {
    const huge = `1${"0".repeat(30)}`;
    const records = [payment("nan", "abc"), payment("inf", "Infinity"), payment("huge", huge)];
    const lines = [credit(1, "Infinity"), credit(2, "abc"), credit(3, huge), credit(4, huge)];
    expect(ids(matchStatementLines(lines, records, [], []))).toEqual([null, null, "huge", null]);
  });
});
