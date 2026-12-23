/**
 * Fixed-point decimal arithmetic for money.
 * Stores values as integers in the smallest unit (paise for INR).
 * All operations return string results with 2 decimal places.
 */

import { divRoundHalfUp, parseDecimal, pow10, toPaiseExact } from "./decimal.js";

const SCALE = 100; // 2 decimal places

/**
 * Integer paise of the form every NUMERIC(15,2) column and `fromPaise` produce ("1234.50", "-0.05"),
 * read digit by digit; null for any other text, which takes the general (BigInt) path. At most 15
 * digits, so the result is always an exact integer. Reports parse amounts millions of times.
 */
function twoDecimalPaise(text: string): number | null {
  const dot = text.length - 3;
  const start = text.charCodeAt(0) === 45 /* - */ ? 1 : 0;
  if (dot <= start || dot - start > 13 || text.charCodeAt(dot) !== 46 /* . */) return null;
  let paise = 0;
  for (let i = start; i < text.length; i++) {
    if (i === dot) continue;
    const digit = text.charCodeAt(i) - 48;
    if (!(digit >= 0 && digit <= 9)) return null;
    paise = paise * 10 + digit;
  }
  return start === 1 && paise !== 0 ? -paise : paise; // never -0
}

/**
 * Parse a string/number to integer paise. A plain decimal STRING is read exactly
 * (BigInt, rounded half-up once); anything else falls back to the old float path.
 */
function toPaise(value: string | number): number {
  if (typeof value === "string") {
    const simple = twoDecimalPaise(value);
    if (simple !== null) return simple;
    const exact = toPaiseExact(value);
    if (exact !== null) return Number(exact);
  }
  const num = typeof value === "string" ? parseFloat(value) : value;
  if (isNaN(num)) return 0;
  return Math.round(num * SCALE);
}

/** Format paise back to a decimal string */
function fromPaise(paise: number): string {
  const sign = paise < 0 ? "-" : "";
  const abs = Math.abs(paise);
  const rupees = Math.floor(abs / SCALE);
  const paisePart = abs % SCALE;
  return `${sign}${rupees}.${String(paisePart).padStart(2, "0")}`;
}

export const money = {
  /** Add two money values */
  add(a: string | number, b: string | number): string {
    return fromPaise(toPaise(a) + toPaise(b));
  },

  /** Subtract b from a */
  sub(a: string | number, b: string | number): string {
    return fromPaise(toPaise(a) - toPaise(b));
  },

  /**
   * Multiply a money value by a factor (e.g., quantity). The product of integer
   * paise and a decimal factor is computed exactly and rounded half-up ONCE.
   */
  mul(amount: string | number, factor: string | number): string {
    const a = toPaise(amount);
    const exact = parseDecimal(factor);
    if (exact) return fromPaise(Number(divRoundHalfUp(BigInt(a) * exact.int, pow10(exact.scale))));
    const f = typeof factor === "string" ? parseFloat(factor) : factor;
    return fromPaise(Math.round(a * f));
  },

  /** Calculate percentage of a value: amount * (percent / 100), exact, rounded half-up once. */
  percent(amount: string | number, pct: string | number): string {
    const a = toPaise(amount);
    const exact = parseDecimal(pct);
    if (exact) return fromPaise(Number(divRoundHalfUp(BigInt(a) * exact.int, 100n * pow10(exact.scale))));
    const p = typeof pct === "string" ? parseFloat(pct) : pct;
    return fromPaise(Math.round((a * p) / 100));
  },

  /** Sum an array of money values */
  sum(values: (string | number)[]): string {
    const total = values.reduce<number>((acc, v) => acc + toPaise(v), 0);
    return fromPaise(total);
  },

  /** Compare: returns -1, 0, or 1 */
  compare(a: string | number, b: string | number): number {
    const diff = toPaise(a) - toPaise(b);
    return diff < 0 ? -1 : diff > 0 ? 1 : 0;
  },

  /** Check if value is zero */
  isZero(value: string | number): boolean {
    return toPaise(value) === 0;
  },

  /** Check if value is positive */
  isPositive(value: string | number): boolean {
    return toPaise(value) > 0;
  },

  /** Max of 0 and value */
  max0(value: string | number): string {
    return fromPaise(Math.max(0, toPaise(value)));
  },

  /**
   * Split an amount into two halves that add back to it exactly, in integer
   * paise. The first half is ceil(amount / 2), i.e. the odd paisa, if any, goes
   * to the FIRST half (e.g. 102.59 -> ["51.30", "51.29"]); the second half is
   * the remainder.
   *
   * This is THE intra-state GST split: the first half is CGST, the second SGST,
   * and it is the e-invoice (IRP) rule: CGST = round-half-up(tax / 2), SGST =
   * tax - CGST. The IRP-signed e-invoice is what the government holds, so every
   * surface that splits tax (ledger, ITC ledger, GSTR-1 / 3B / 9, invoice PDF,
   * e-way bill, the IRP payload itself) must use it, and apply it PER LINE (see
   * `splitGstByLine`), exactly as the IRP payload does. Negative amounts split
   * symmetrically (-102.59 -> ["-51.30", "-51.29"]).
   */
  splitHalf(amount: string | number): [string, string] {
    const total = toPaise(amount);
    const abs = Math.abs(total);
    const first = Math.ceil(abs / 2);
    const second = abs - first;
    const sign = total < 0 ? -1 : 1;
    return [fromPaise(sign * first), fromPaise(sign * second)];
  },

  /** Parse to number (for display only — not for further calculation) */
  toNumber(value: string | number): number {
    return toPaise(value) / SCALE;
  },
};
