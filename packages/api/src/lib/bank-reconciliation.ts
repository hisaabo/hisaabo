/**
 * bank-reconciliation.ts — Matching algorithm for bank statement reconciliation.
 *
 * WHY THIS FILE EXISTS:
 * The reconciliation engine needs to correlate bank statement lines (imported CSV)
 * with internal records (payments received, expenses paid, bank transactions).
 * Indian banking uses specific reference formats for UPI, NEFT, RTGS, IMPS, and
 * cheque transactions that we can parse to improve match confidence.
 *
 * Confidence tiers:
 *   1.0 — Exact: amount + same day + reference number matches
 *   0.9 — Strong: amount + within 2 days
 *   0.8 — Narration: UPI VPA / cheque / NEFT ref parsed + amount matches
 *   0.7 — Partial: amount + within 3–7 days
 *   <0.7 — No match
 */

import type { ParsedStatementLine } from "./csv-parser.js";

// ── Types ─────────────────────────────────────────────────────────────────────

export interface Payment {
  id: string;
  amount: string;
  paymentDate: Date;
  referenceNumber?: string | null;
  mode: string;
  partyId?: string | null;
}

export interface Expense {
  id: string;
  amount: string;
  expenseDate: Date;
  referenceNumber?: string | null;
  description?: string | null;
  category?: string | null;
}

export interface BankTransaction {
  id: string;
  amount: string;
  transactionDate: Date;
  referenceType?: string | null;
  referenceId?: string | null;
  description?: string | null;
}

export type MatchType = "payment" | "expense" | "bank_transaction";

export interface MatchResult {
  lineNumber: number;
  /** Null = no match found */
  matchedId: string | null;
  matchType: MatchType | null;
  confidence: number;
  /** Human-readable reason for confidence score */
  reason: string;
}

export interface CategorizationRule {
  id: string;
  matchField: "narration" | "reference";
  matchType: "contains" | "starts_with" | "exact" | "regex";
  matchValue: string;
  action: "create_expense" | "ignore" | "tag_party";
  expenseCategory?: string | null;
  partyId?: string | null;
  priority: number;
  isActive: boolean;
}

export interface CategorizationResult {
  action: "create_expense" | "ignore" | "tag_party";
  category?: string;
  partyId?: string;
}

export interface ParsedNarration {
  upiId?: string;
  upiName?: string;
  chequeNumber?: string;
  neftRef?: string;
  impsRef?: string;
  rtgsRef?: string;
}

// ── Narration Parsing ─────────────────────────────────────────────────────────

/**
 * Parse structured references from Indian bank statement narrations.
 *
 * Common formats:
 *   UPI:  UPI/<VPA>/<name>/<txnid>  or  UPI-<txnid>-<VPA>-<name>
 *   NEFT: NEFT/<UTR>/<remitter>  or  NEFT-CMS-<UTR>
 *   IMPS: IMPS/<ref>/<remitter>  or  IMPS-<ref>
 *   CHQ:  CHQ NO 123456  or  CHEQUE NUMBER 123456
 *   RTGS: RTGS/<UTR>/<remitter>
 */
export function parseNarration(narration: string): ParsedNarration {
  const result: ParsedNarration = {};
  const s = narration.trim();

  // UPI VPA: UPI/<VPA>/<name>/<txnid>  or  UPI-<txnid>-<VPA>
  const upiSlash = s.match(/UPI[-/]([^/\s@-]+@[^/\s-]+)[-/]([^/\s-]+)/i);
  if (upiSlash) {
    result.upiId = upiSlash[1]!.toLowerCase();
    result.upiName = upiSlash[2];
  } else {
    // UPI VPA without the standard separator
    const upiAt = s.match(/(?:UPI[/\s-]+)([A-Za-z0-9._]+@[A-Za-z0-9]+)/i);
    if (upiAt) {
      result.upiId = upiAt[1]!.toLowerCase();
    }
  }

  // Cheque number: CHQ NO / CHQ. NO / CHEQUE NO / CQ
  const cheque = s.match(/(?:CHQ(?:UE)?[\s.]*(?:NO|NUMBER)?[\s.:]*|CQ\s*NO\s*)(\d{5,9})/i);
  if (cheque) {
    result.chequeNumber = cheque[1];
  }

  // NEFT UTR: NEFT/<UTR>/...  or  NEFT-CMS-<anything>/<UTR>
  const neft = s.match(/NEFT[-/](?:CMS[-/][^/]+[-/])?([A-Z0-9]{16,22})/i);
  if (neft) {
    result.neftRef = neft[1];
  }

  // IMPS ref
  const imps = s.match(/IMPS[/\s-]+([A-Z0-9]{10,20})/i);
  if (imps) {
    result.impsRef = imps[1];
  }

  // RTGS UTR
  const rtgs = s.match(/RTGS[/\s-]+([A-Z0-9]{16,22})/i);
  if (rtgs) {
    result.rtgsRef = rtgs[1];
  }

  return result;
}

// ── Matching Engine ───────────────────────────────────────────────────────────

const PAISE_TOLERANCE = 1; // 1 paise tolerance for float/rounding artefacts

function toPaise(v: string | number): number {
  return Math.round(parseFloat(String(v)) * 100);
}

/**
 * Index records by integer paise, so a statement line only looks at the records whose amount is
 * within PAISE_TOLERANCE of its own instead of scanning (and re-parsing) every record. A large
 * statement is matched synchronously on the API's event loop, so lines x records matters here.
 *
 * The lookup returns records in their original order: within a confidence tier the first record wins.
 */
function indexByAmount<T extends { amount: string }>(records: readonly T[]): (amount: string) => readonly T[] {
  const buckets = new Map<number, Array<{ position: number; record: T }>>();
  records.forEach((record, position) => {
    const paise = toPaise(record.amount);
    if (!Number.isFinite(paise)) return; // an unreadable amount matches nothing
    const bucket = buckets.get(paise);
    if (bucket) bucket.push({ position, record });
    else buckets.set(paise, [{ position, record }]);
  });

  const cache = new Map<number, readonly T[]>();
  return (amount) => {
    const paise = toPaise(amount);
    let found = cache.get(paise);
    if (!found) {
      const near: Array<{ position: number; record: T }> = [];
      // A Set, not a counting loop: a garbage amount in the file can be Infinity or so large that +1 is a no-op.
      for (const key of new Set([paise - PAISE_TOLERANCE, paise, paise + PAISE_TOLERANCE])) {
        if (!(Math.abs(key - paise) <= PAISE_TOLERANCE)) continue;
        for (const entry of buckets.get(key) ?? []) near.push(entry);
      }
      found = near.sort((a, b) => a.position - b.position).map((entry) => entry.record);
      cache.set(paise, found);
    }
    return found;
  };
}

function daysDiff(a: Date, b: Date): number {
  return Math.abs((a.getTime() - b.getTime()) / 86_400_000);
}

/**
 * Match a set of statement lines against payments, expenses, and bank transactions.
 *
 * Each line is tried in order of confidence tier:
 *   1. Exact: amount + same-day + reference
 *   2. Strong: amount + ≤2 days
 *   3. Narration: parsed UPI/cheque/NEFT ref + amount
 *   4. Partial: amount + ≤7 days
 *
 * Payments are tried for credit lines (money coming in).
 * Expenses are tried for debit lines (money going out).
 * BankTransactions are tried for both.
 */
export function matchStatementLines(
  lines: ParsedStatementLine[],
  payments: Payment[],
  expenses: Expense[],
  bankTransactions: BankTransaction[],
  rules: CategorizationRule[] = [],
): MatchResult[] {
  const usedPayments = new Set<string>();
  const usedExpenses = new Set<string>();
  const usedBankTxns = new Set<string>();

  const paymentsByAmount = indexByAmount(payments);
  const expensesByAmount = indexByAmount(expenses);
  const bankTxnsByAmount = indexByAmount(bankTransactions);

  return lines.map((line) => {
    const isCredit = toPaise(line.credit) > 0;
    const isDebit = toPaise(line.debit) > 0;
    const lineAmount = isCredit ? line.credit : line.debit;
    const lineDate = line.transactionDate;
    // Only records with the line's amount: every tier below requires it.
    const linePayments = isCredit ? paymentsByAmount(lineAmount) : [];
    const lineExpenses = isDebit ? expensesByAmount(lineAmount) : [];
    const lineBankTxns = bankTxnsByAmount(lineAmount);

    // ── Tier 1: Exact match ──────────────────────────────────────────────────
    if (isCredit) {
      for (const p of linePayments) {
        if (usedPayments.has(p.id)) continue;
        if (daysDiff(lineDate, p.paymentDate) > 0.5) continue; // same day
        if (
          line.referenceNumber &&
          p.referenceNumber &&
          normaliseRef(line.referenceNumber) === normaliseRef(p.referenceNumber)
        ) {
          usedPayments.add(p.id);
          return { lineNumber: line.lineNumber, matchedId: p.id, matchType: "payment", confidence: 1.0, reason: "Exact: amount + date + reference" };
        }
      }
    }

    if (isDebit) {
      for (const e of lineExpenses) {
        if (usedExpenses.has(e.id)) continue;
        if (daysDiff(lineDate, e.expenseDate) > 0.5) continue;
        if (
          line.referenceNumber &&
          e.referenceNumber &&
          normaliseRef(line.referenceNumber) === normaliseRef(e.referenceNumber)
        ) {
          usedExpenses.add(e.id);
          return { lineNumber: line.lineNumber, matchedId: e.id, matchType: "expense", confidence: 1.0, reason: "Exact: amount + date + reference" };
        }
      }
    }

    // Bank transactions (both credit and debit)
    for (const bt of lineBankTxns) {
      if (usedBankTxns.has(bt.id)) continue;
      if (daysDiff(lineDate, bt.transactionDate) > 0.5) continue;
      if (
        line.referenceNumber &&
        bt.description &&
        normaliseRef(line.referenceNumber) === normaliseRef(bt.description)
      ) {
        usedBankTxns.add(bt.id);
        return { lineNumber: line.lineNumber, matchedId: bt.id, matchType: "bank_transaction", confidence: 1.0, reason: "Exact: amount + date + reference" };
      }
    }

    // ── Tier 2: Strong (amount + ≤2 days) ────────────────────────────────────
    if (isCredit) {
      for (const p of linePayments) {
        if (usedPayments.has(p.id)) continue;
        if (daysDiff(lineDate, p.paymentDate) <= 2) {
          usedPayments.add(p.id);
          return { lineNumber: line.lineNumber, matchedId: p.id, matchType: "payment", confidence: 0.9, reason: "Strong: amount + within 2 days" };
        }
      }
    }

    if (isDebit) {
      for (const e of lineExpenses) {
        if (usedExpenses.has(e.id)) continue;
        if (daysDiff(lineDate, e.expenseDate) <= 2) {
          usedExpenses.add(e.id);
          return { lineNumber: line.lineNumber, matchedId: e.id, matchType: "expense", confidence: 0.9, reason: "Strong: amount + within 2 days" };
        }
      }
    }

    for (const bt of lineBankTxns) {
      if (usedBankTxns.has(bt.id)) continue;
      if (daysDiff(lineDate, bt.transactionDate) <= 2) {
        usedBankTxns.add(bt.id);
        return { lineNumber: line.lineNumber, matchedId: bt.id, matchType: "bank_transaction", confidence: 0.9, reason: "Strong: amount + within 2 days" };
      }
    }

    // ── Tier 3: Narration-based (UPI/cheque/NEFT + amount) ───────────────────
    const parsed = parseNarration(line.narration ?? "");
    const hasNarrationRef = parsed.upiId || parsed.chequeNumber || parsed.neftRef || parsed.impsRef || parsed.rtgsRef;

    if (hasNarrationRef) {
      if (isCredit) {
        for (const p of linePayments) {
          if (usedPayments.has(p.id)) continue;
          if (narrationMatchesRecord(parsed, p.referenceNumber, undefined)) {
            usedPayments.add(p.id);
            return { lineNumber: line.lineNumber, matchedId: p.id, matchType: "payment", confidence: 0.8, reason: "Narration: parsed reference + amount" };
          }
        }
      }

      if (isDebit) {
        for (const e of lineExpenses) {
          if (usedExpenses.has(e.id)) continue;
          if (narrationMatchesRecord(parsed, e.referenceNumber, e.description)) {
            usedExpenses.add(e.id);
            return { lineNumber: line.lineNumber, matchedId: e.id, matchType: "expense", confidence: 0.8, reason: "Narration: parsed reference + amount" };
          }
        }
      }
    }

    // ── Tier 4: Partial (amount + ≤7 days) ───────────────────────────────────
    if (isCredit) {
      for (const p of linePayments) {
        if (usedPayments.has(p.id)) continue;
        if (daysDiff(lineDate, p.paymentDate) <= 7) {
          usedPayments.add(p.id);
          return { lineNumber: line.lineNumber, matchedId: p.id, matchType: "payment", confidence: 0.7, reason: "Partial: amount + within 7 days" };
        }
      }
    }

    if (isDebit) {
      for (const e of lineExpenses) {
        if (usedExpenses.has(e.id)) continue;
        if (daysDiff(lineDate, e.expenseDate) <= 7) {
          usedExpenses.add(e.id);
          return { lineNumber: line.lineNumber, matchedId: e.id, matchType: "expense", confidence: 0.7, reason: "Partial: amount + within 7 days" };
        }
      }
    }

    // ── No match: apply categorization rules ─────────────────────────────────
    const ruleResult = applyCategorizationRules(
      line.narration ?? "",
      line.referenceNumber ?? "",
      rules,
    );

    return {
      lineNumber: line.lineNumber,
      matchedId: null,
      matchType: null,
      confidence: 0,
      reason: ruleResult ? `Rule: ${ruleResult.action}` : "Unmatched",
    };
  });
}

// ── Categorization Rules ──────────────────────────────────────────────────────

/**
 * Apply categorization rules to an unmatched statement line.
 * Rules are sorted by priority (higher priority first).
 * Returns the first matching rule's action, or null if none match.
 */
export function applyCategorizationRules(
  narration: string,
  reference: string,
  rules: CategorizationRule[],
): CategorizationResult | null {
  const sorted = [...rules]
    .filter((r) => r.isActive)
    .sort((a, b) => b.priority - a.priority);

  for (const rule of sorted) {
    const target = rule.matchField === "narration" ? narration : reference;
    if (matchesRule(target, rule.matchType, rule.matchValue)) {
      return {
        action: rule.action,
        category: rule.expenseCategory ?? undefined,
        partyId: rule.partyId ?? undefined,
      };
    }
  }

  return null;
}

function matchesRule(
  target: string,
  matchType: "contains" | "starts_with" | "exact" | "regex",
  matchValue: string,
): boolean {
  const t = target.toLowerCase();
  const v = matchValue.toLowerCase();

  switch (matchType) {
    case "contains":
      return t.includes(v);
    case "starts_with":
      return t.startsWith(v);
    case "exact":
      return t === v;
    case "regex": {
      try {
        return new RegExp(matchValue, "i").test(target);
      } catch {
        return false;
      }
    }
    default:
      return false;
  }
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function normaliseRef(ref: string): string {
  return ref.trim().toUpperCase().replace(/\s+/g, "");
}

function narrationMatchesRecord(
  parsed: ParsedNarration,
  referenceNumber: string | null | undefined,
  description: string | null | undefined,
): boolean {
  if (!referenceNumber && !description) return false;

  const haystack = [referenceNumber, description]
    .filter(Boolean)
    .join(" ")
    .toUpperCase();

  if (parsed.chequeNumber && haystack.includes(parsed.chequeNumber)) return true;
  if (parsed.neftRef && haystack.includes(parsed.neftRef)) return true;
  if (parsed.impsRef && haystack.includes(parsed.impsRef)) return true;
  if (parsed.rtgsRef && haystack.includes(parsed.rtgsRef)) return true;
  if (parsed.upiId) {
    const upiUpper = parsed.upiId.toUpperCase();
    if (haystack.includes(upiUpper)) return true;
  }

  return false;
}
