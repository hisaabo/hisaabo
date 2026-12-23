import PDFDocument from "pdfkit";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";
import { money, splitDocumentGst, BUSINESS_TIME_ZONE, isIntraStateSupply } from "@hisaabo/shared";

const __dirname = dirname(fileURLToPath(import.meta.url));
const FONT_REGULAR = resolve(__dirname, "../../fonts/NotoSans-Regular.ttf");
const FONT_BOLD = resolve(__dirname, "../../fonts/NotoSans-Bold.ttf");

// ── Types ──────────────────────────────────────────────────────

export interface InvoicePDFData {
  // Business
  businessName: string;
  businessLegalName?: string;
  businessGstin?: string;
  businessPan?: string;
  businessPhone?: string;
  businessEmail?: string;
  businessAddress?: string;
  businessCity?: string;
  businessState?: string;
  businessPincode?: string;

  // Party
  partyName: string;
  partyPhone?: string;
  partyEmail?: string;
  partyGstin?: string;
  partyBillingAddress?: string;
  partyCity?: string;
  partyState?: string;

  // Invoice
  invoiceNumber: string;
  invoiceDate: string;
  dueDate?: string;
  type: "sale" | "purchase";

  // Line items
  lineItems: Array<{
    /**
     * Required snapshot of the item name at billing time. Rendered as the
     * primary bold line in every invoice template.
     */
    itemName: string;
    /**
     * Optional free-text line notes (e.g. "Keep separate from order #42").
     * Rendered as a smaller italic secondary line below itemName when
     * non-empty. Null/empty produces no extra line.
     */
    description?: string | null;
    quantity: string;
    unit?: string; // base unit or selected alt unit (e.g. "kg", "box")
    unitPrice: string;
    taxPercent: string;
    taxAmount: string;
    discountPercent: string;
    totalAmount: string;
  }>;

  // Totals
  subtotal: string;
  taxAmount: string;
  discountAmount: string;
  totalAmount: string;
  amountPaid: string;

  // Optional
  notes?: string;
  termsAndConditions?: string;

  // Payment info (shown on invoice for customer)
  bankAccountName?: string;
  bankAccountNumber?: string;
  bankIfsc?: string;
  bankName?: string;
  upiId?: string;        // e.g., "business@upi"
  upiQrDataUrl?: string; // pre-generated QR code as data URL
  upiPayUrl?: string;    // upi://pay?... deep link — makes QR clickable in PDF

  // GST
  gstRegistrationType?: "regular" | "composition" | "unregistered";
  businessStateCode?: string; // 2-digit state code
  partyStateCode?: string;
  lineItemHsn?: string[]; // HSN/SAC code per line item (parallel array)

  // Freemium branding
  isPaidPlan?: boolean; // true = no branding, false/undefined = show "Powered by hisaabo.in"

  // Payment status for diagonal stamp badge
  status?: string; // invoice status for stamp badge (paid, partial, overdue, cancelled, draft)

  // Business logo — raw PNG or JPEG bytes. Rendered with preserved aspect
  // inside a fixed per-template bounding box. Missing/corrupt bytes are
  // silently skipped — a broken logo must never break the invoice.
  // Uint8Array is accepted too because worker_threads structured-clone
  // may strip the Buffer subclass on transfer.
  logoBuffer?: Buffer | Uint8Array;
}

export type PDFFormat = "a5" | "a4" | "thermal";

// ── Helpers ────────────────────────────────────────────────────

// Built once: constructing an Intl formatter costs far more than using it, and an invoice formats several cells per line.
const currencyFormatter = new Intl.NumberFormat("en-IN", {
  style: "currency",
  currency: "INR",
  minimumFractionDigits: 2,
});

// The business-calendar date (IST), not the server's: an invoice dated 1 April is stored as
// 31 March 18:30 UTC and must print as 01 Apr.
const dateFormatter = new Intl.DateTimeFormat("en-IN", {
  day: "2-digit",
  month: "short",
  year: "numeric",
  timeZone: BUSINESS_TIME_ZONE,
});

function fmt(amount: string | number): string {
  return currencyFormatter.format(typeof amount === "string" ? parseFloat(amount) : amount);
}

export function fmtDate(dateStr: string): string {
  return dateFormatter.format(new Date(dateStr));
}

// Number to words for Indian billing
function numberToWords(num: number): string {
  if (num === 0) return "Zero";
  const ones = ["", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine",
    "Ten", "Eleven", "Twelve", "Thirteen", "Fourteen", "Fifteen", "Sixteen", "Seventeen", "Eighteen", "Nineteen"];
  const tens = ["", "", "Twenty", "Thirty", "Forty", "Fifty", "Sixty", "Seventy", "Eighty", "Ninety"];

  function chunk(n: number): string {
    if (n === 0) return "";
    if (n < 20) return ones[n];
    if (n < 100) return tens[Math.floor(n / 10)] + (n % 10 ? " " + ones[n % 10] : "");
    return ones[Math.floor(n / 100)] + " Hundred" + (n % 100 ? " and " + chunk(n % 100) : "");
  }

  const crore = Math.floor(num / 10000000);
  const lakh = Math.floor((num % 10000000) / 100000);
  const thousand = Math.floor((num % 100000) / 1000);
  const rest = Math.floor(num % 1000);
  const paise = Math.round((num % 1) * 100);

  let words = "";
  if (crore) words += chunk(crore) + " Crore ";
  if (lakh) words += chunk(lakh) + " Lakh ";
  if (thousand) words += chunk(thousand) + " Thousand ";
  if (rest) words += chunk(rest);
  words = words.trim() + " Rupees";
  if (paise) words += " and " + chunk(paise) + " Paise";
  return words + " Only";
}

// ── GST helpers ────────────────────────────────────────────────

function getInvoiceTitle(data: InvoicePDFData): string {
  if (data.type === "purchase") return "PURCHASE INVOICE";
  if (!data.gstRegistrationType || data.gstRegistrationType === "unregistered") return "INVOICE";
  if (data.gstRegistrationType === "composition") return "BILL OF SUPPLY";
  return "TAX INVOICE";
}

function isGstRegistered(data: InvoicePDFData): boolean {
  return data.gstRegistrationType === "regular" || data.gstRegistrationType === "composition";
}

// CGST + SGST or IGST: the ONE decision of @hisaabo/shared (the GSTIN's state, then the state code, then
// the state name), the same one the returns, the ledger, the e-invoice and the e-way bill use, so the
// document never shows a split the filing contradicts.
export function isSameState(data: InvoicePDFData): boolean {
  return isIntraStateSupply(
    { gstin: data.businessGstin, stateCode: data.businessStateCode, state: data.businessState },
    { gstin: data.partyGstin, stateCode: data.partyStateCode, state: data.partyState },
  );
}

export interface GstBreakdown {
  rate: string;
  taxable: number;
  cgst: number;
  sgst: number;
  igst: number;
}

export function buildGstBreakdown(data: InvoicePDFData): GstBreakdown[] {
  const sameState = isSameState(data);
  const map = new Map<string, GstBreakdown>();

  // Money is added in integer paise, and each line's tax is split with the one CGST / SGST rule
  // (the e-invoice one: odd paisa to CGST), so the rows add up to the tax on the invoice.
  for (const item of data.lineItems) {
    const rate = item.taxPercent;
    const taxable = money.sub(item.totalAmount, item.taxAmount);

    if (!map.has(rate)) {
      map.set(rate, { rate, taxable: 0, cgst: 0, sgst: 0, igst: 0 });
    }
    const entry = map.get(rate)!;
    entry.taxable = money.toNumber(money.add(entry.taxable, taxable));
    if (sameState) {
      const [cgst, sgst] = money.splitHalf(item.taxAmount);
      entry.cgst = money.toNumber(money.add(entry.cgst, cgst));
      entry.sgst = money.toNumber(money.add(entry.sgst, sgst));
    } else {
      entry.igst = money.toNumber(money.add(entry.igst, item.taxAmount));
    }
  }

  return Array.from(map.values());
}

// ── Drawing primitives ────────────────────────────────────────

function hLine(
  doc: InstanceType<typeof PDFDocument>,
  x: number,
  y: number,
  w: number,
  color: string,
  weight = 0.5
) {
  doc.save();
  doc.strokeColor(color).lineWidth(weight)
    .moveTo(x, y).lineTo(x + w, y).stroke();
  doc.restore();
}

function filledRect(
  doc: InstanceType<typeof PDFDocument>,
  x: number,
  y: number,
  w: number,
  h: number,
  color: string
) {
  doc.save();
  doc.rect(x, y, w, h).fill(color);
  doc.restore();
}

function borderedRect(
  doc: InstanceType<typeof PDFDocument>,
  x: number,
  y: number,
  w: number,
  h: number,
  strokeColor: string,
  _weight = 0.5
) {
  doc.save();
  doc.rect(x, y, w, h).stroke(strokeColor);
  doc.restore();
}

/**
 * Draw a logo inside a fixed bounding box, preserving the original aspect
 * ratio. PDFKit's `fit` option scales proportionally so a tall image keeps
 * its height-dominant silhouette and a wide image keeps its width-dominant
 * one — nothing gets stretched or cropped.
 *
 * Returns true when a logo was actually drawn, so callers can decide whether
 * to allocate visual space (e.g. shift the business name down by `h`).
 * Corrupt bytes are swallowed silently — a broken logo must never break the
 * invoice.
 */
function drawLogo(
  doc: InstanceType<typeof PDFDocument>,
  buf: Buffer | Uint8Array | undefined,
  x: number,
  y: number,
  w: number,
  h: number,
  align?: "center" | "right",
): boolean {
  if (!buf || buf.length === 0) return false;
  try {
    // Cross-worker-thread transfer may deliver a plain Uint8Array. PDFKit's
    // image path expects a Buffer, so normalize.
    const asBuffer = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
    // PDFKit's `fit` scales proportionally into [w, h]; align defaults to
    // upper-left, which is what we want for left-aligned placements.
    doc.image(asBuffer, x, y, align ? { fit: [w, h], align } : { fit: [w, h] });
    return true;
  } catch {
    return false;
  }
}

// ── A4 GST Invoice ─────────────────────────────────────────────
// Full GST-compliant Tax Invoice layout for registered businesses

function generateA4Invoice(doc: InstanceType<typeof PDFDocument>, data: InvoicePDFData) {
  const pageW = 595.28; // A4
  const pageH = 841.89;
  const margin = 36;
  const contentW = pageW - margin * 2;
  let y = margin;

  // Design tokens
  const cPrimary   = "#111827"; // near-black for headings/body
  const cSecondary = "#374151"; // dark gray for content
  const cMuted     = "#6b7280"; // mid gray for labels
  const cLight     = "#9ca3af"; // light gray for fine print
  const cAccent    = "#4f46e5"; // indigo accent
  const cBorder    = "#d1d5db"; // light gray border
  const cBg        = "#f9fafb"; // near-white background fill
  const cHeaderBg  = "#f3f4f6"; // section header background

  const gstMode = isGstRegistered(data);
  const sameState = isSameState(data);
  const titleLabel = getInvoiceTitle(data);

  // ── Pagination ────────────────────────────────────────────
  // Sections are placed by hand from the running `y`, and PDFKit's own auto-break is off for A4
  // (see generateInvoicePDF), so page breaks are decided here: before a block is drawn, from
  // the block's height. Heights below are each block's full `y` advance, so an invoice that fits
  // on one page never breaks.
  const bottomY = pageH - margin;
  const drawPageBorder = () =>
    borderedRect(doc, margin - 4, margin - 4, contentW + 8, pageH - margin * 2 + 8, cBorder, 0.75);
  /** Start a new page unless `h` more points fit above the bottom margin. Returns true on a break. */
  const ensureSpace = (h: number): boolean => {
    if (y + h <= bottomY) return false;
    doc.addPage();
    drawPageBorder();
    y = margin;
    return true;
  };
  // The footer (disclaimer and, on the free plan, the branding line) is kept with the last block
  // above it, so it never ends up alone on a page of its own.
  const footerH = data.isPaidPlan ? 13 : 23;

  // ── Page outer border ──────────────────────────────────────
  drawPageBorder();

  // ── Title banner ──────────────────────────────────────────
  filledRect(doc, margin - 4, y - 4, contentW + 8, 28, cAccent);
  doc.fontSize(13).fillColor("#ffffff").font("NotoSans-Bold")
    .text(titleLabel, margin - 4, y + 4, { width: contentW + 8, align: "center" });
  y += 32;

  // ── Top section: Seller | Invoice Details ─────────────────
  const topSectionH = 120;
  const leftW = contentW * 0.56;
  const rightW = contentW - leftW;
  const rightX = margin + leftW;

  // Background fills
  filledRect(doc, margin - 4, y, leftW + 4, topSectionH, cBg);
  filledRect(doc, rightX, y, rightW + 4, topSectionH, "#ffffff");

  // Vertical divider between left and right
  doc.save();
  doc.strokeColor(cBorder).lineWidth(0.5)
    .moveTo(rightX, y).lineTo(rightX, y + topSectionH).stroke();
  doc.restore();

  // Bottom border for the top section
  hLine(doc, margin - 4, y + topSectionH, contentW + 8, cBorder);

  // Left: Seller details
  let ly = y + 8;

  // Logo goes top-left of the seller block inside a fixed 80×56 box.
  // Text shifts right and narrows when a logo is present so nothing overlaps;
  // PDFKit preserves the original aspect ratio via the `fit` option so tall
  // and wide logos both render correctly.
  const A4_LOGO_W = 80;
  const A4_LOGO_H = 56;
  const A4_LOGO_GAP = 8;
  const hasLogo = drawLogo(doc, data.logoBuffer, margin, ly, A4_LOGO_W, A4_LOGO_H);
  const sellerTextX = hasLogo ? margin + A4_LOGO_W + A4_LOGO_GAP : margin;
  const sellerTextW = leftW - 10 - (hasLogo ? A4_LOGO_W + A4_LOGO_GAP : 0);

  doc.fontSize(6.5).fillColor(cMuted).font("NotoSans-Bold")
    .text("SELLER DETAILS", sellerTextX, ly);
  ly += 12;

  doc.fontSize(11).fillColor(cPrimary).font("NotoSans-Bold")
    .text(data.businessName, sellerTextX, ly, { width: sellerTextW });
  ly += 16;

  if (data.businessLegalName && data.businessLegalName !== data.businessName) {
    doc.fontSize(8).fillColor(cSecondary).font("NotoSans")
      .text(data.businessLegalName, sellerTextX, ly, { width: sellerTextW });
    ly += 11;
  }

  // Once we've moved past the logo box vertically, text can snap back to the
  // left margin so the rest of the seller details use the full column width.
  const logoBottom = y + 8 + A4_LOGO_H;
  if (hasLogo && ly >= logoBottom) {
    // fall through — sellerTextX/W kept below but will be reset per-line
  }

  const bizAddrParts: string[] = [];
  if (data.businessAddress) bizAddrParts.push(data.businessAddress);
  const bizCityLine = [data.businessCity, data.businessState, data.businessPincode].filter(Boolean).join(", ");
  if (bizCityLine) bizAddrParts.push(bizCityLine);

  // Helper: returns [x, w] for a seller-text line at the current `ly`,
  // narrowing and right-shifting while inside the logo's vertical span.
  const sellerPos = (): [number, number] => {
    const insideLogo = hasLogo && ly < logoBottom;
    return insideLogo
      ? [sellerTextX, sellerTextW]
      : [margin, leftW - 10];
  };

  doc.fontSize(7.5).fillColor(cSecondary).font("NotoSans");
  for (const line of bizAddrParts) {
    const [lx, lw] = sellerPos();
    doc.text(line, lx, ly, { width: lw });
    ly += 10;
  }

  if (gstMode && data.businessGstin) {
    const [lx, lw] = sellerPos();
    doc.fontSize(7.5).fillColor(cSecondary).font("NotoSans-Bold")
      .text(`GSTIN: ${data.businessGstin}`, lx, ly, { width: lw });
    ly += 10;
  }

  const stateDisplay = [data.businessState, data.businessStateCode ? `(${data.businessStateCode})` : ""].filter(Boolean).join(" ");
  if (stateDisplay) {
    const [lx, lw] = sellerPos();
    doc.fontSize(7.5).fillColor(cSecondary).font("NotoSans")
      .text(`State: ${stateDisplay}`, lx, ly, { width: lw });
    ly += 10;
  }

  if (data.businessPan) {
    const [lx, lw] = sellerPos();
    doc.fontSize(7.5).fillColor(cSecondary).font("NotoSans")
      .text(`PAN: ${data.businessPan}`, lx, ly, { width: lw });
    ly += 10;
  }

  if (data.businessPhone) {
    const [lx, lw] = sellerPos();
    doc.fontSize(7.5).fillColor(cMuted).font("NotoSans")
      .text(`Ph: ${data.businessPhone}`, lx, ly, { width: lw });
    ly += 10;
  }
  if (data.businessEmail) {
    const [lx, lw] = sellerPos();
    doc.fontSize(7.5).fillColor(cMuted).font("NotoSans")
      .text(data.businessEmail, lx, ly, { width: lw });
  }

  // Right: Invoice metadata
  let ry = y + 8;
  const labelX = rightX + 8;
  const valueX = rightX + 90;
  const metaW = rightW - 16;

  doc.fontSize(6.5).fillColor(cMuted).font("NotoSans-Bold")
    .text("INVOICE DETAILS", labelX, ry);
  ry += 14;

  function metaRow(label: string, value: string) {
    doc.fontSize(7.5).fillColor(cMuted).font("NotoSans")
      .text(label, labelX, ry, { width: 78 });
    doc.fontSize(7.5).fillColor(cPrimary).font("NotoSans-Bold")
      .text(value, valueX, ry, { width: metaW - 78 });
    ry += 12;
  }

  metaRow("Invoice No:", data.invoiceNumber);
  metaRow("Date:", fmtDate(data.invoiceDate));
  if (data.dueDate) metaRow("Due Date:", fmtDate(data.dueDate));

  if (gstMode) {
    const posDisplay = [
      data.partyState || data.businessState,
      (data.partyStateCode || data.businessStateCode) ? `(${data.partyStateCode || data.businessStateCode})` : "",
    ].filter(Boolean).join(" ");
    if (posDisplay) metaRow("Place of Supply:", posDisplay);
    metaRow("Reverse Charge:", "No");
  }

  y += topSectionH + 1;

  // ── Buyer section ─────────────────────────────────────────
  const _buyerSectionH = 60;
  filledRect(doc, margin - 4, y, contentW + 8, 16, cHeaderBg);
  doc.fontSize(6.5).fillColor(cMuted).font("NotoSans-Bold")
    .text("BUYER / BILL TO", margin, y + 4);
  hLine(doc, margin - 4, y + 16, contentW + 8, cBorder);
  y += 22;

  // Buyer info in two columns
  const buyerLeftW = contentW * 0.56;
  const buyerRightX = margin + buyerLeftW;
  const buyerRightW = contentW - buyerLeftW;

  doc.fontSize(9.5).fillColor(cPrimary).font("NotoSans-Bold")
    .text(data.partyName, margin, y, { width: buyerLeftW - 10 });
  y += 13;

  const buyerAddrParts: string[] = [];
  if (data.partyBillingAddress) buyerAddrParts.push(data.partyBillingAddress);
  const partyCityLine = [data.partyCity, data.partyState].filter(Boolean).join(", ");
  if (partyCityLine) buyerAddrParts.push(partyCityLine);

  doc.fontSize(7.5).fillColor(cSecondary).font("NotoSans");
  for (const line of buyerAddrParts) {
    doc.text(line, margin, y, { width: buyerLeftW - 10 });
    y += 10;
  }

  // Buyer right column: GSTIN / state / phone
  let bry = y - (buyerAddrParts.length * 10) - 13;
  if (data.partyPhone) {
    doc.fontSize(7.5).fillColor(cSecondary).font("NotoSans")
      .text(`Ph: ${data.partyPhone}`, buyerRightX, bry, { width: buyerRightW - 4 });
    bry += 10;
  }
  if (data.partyGstin) {
    doc.fontSize(7.5).fillColor(cSecondary).font("NotoSans-Bold")
      .text(`GSTIN: ${data.partyGstin}`, buyerRightX, bry, { width: buyerRightW - 4 });
    bry += 10;
  }
  if (data.partyState) {
    const partyStateDisplay = [data.partyState, data.partyStateCode ? `(${data.partyStateCode})` : ""].filter(Boolean).join(" ");
    doc.fontSize(7.5).fillColor(cSecondary).font("NotoSans")
      .text(`State: ${partyStateDisplay}`, buyerRightX, bry, { width: buyerRightW - 4 });
  }

  y = Math.max(y, bry + 10) + 8;
  hLine(doc, margin - 4, y, contentW + 8, cBorder);
  y += 1;

  // ── Items table ───────────────────────────────────────────
  const showHsn = gstMode && data.lineItemHsn?.some(h => h);

  // Column layout (A4, 515pt content width)
  // #(16) | HSN(45) | Description(flex) | Qty(36) | Rate(64) | Tax%(28) | Tax Amt(54) | Amount(64)
  const COL_IDX  = margin;
  const COL_HSN  = COL_IDX + 20;
  const COL_DESC = showHsn ? COL_HSN + 46 : COL_IDX + 20;
  const COL_AMT  = margin + contentW - 60;
  const COL_TAXAMT = COL_AMT - 56;
  const COL_TAXPCT = COL_TAXAMT - 30;
  const COL_RATE = COL_TAXPCT - 66;
  const COL_QTY  = COL_RATE - 38;
  const DESCW = COL_QTY - COL_DESC - 8;

  // Table header row — redrawn at the top of every page the table continues onto
  const tableHeaderH = 20;
  const drawTableHeader = () => {
    filledRect(doc, margin - 4, y, contentW + 8, tableHeaderH, cHeaderBg);

    doc.fontSize(7).fillColor(cMuted).font("NotoSans-Bold");
    doc.text("#", COL_IDX, y + 6, { width: 16 });
    if (showHsn) doc.text("HSN/SAC", COL_HSN, y + 6, { width: 44 });
    doc.text("DESCRIPTION", COL_DESC, y + 6, { width: DESCW });
    doc.text("QTY", COL_QTY, y + 6, { width: 36, align: "right" });
    doc.text("RATE", COL_RATE, y + 6, { width: 62, align: "right" });
    doc.text("TAX%", COL_TAXPCT, y + 6, { width: 28, align: "right" });
    doc.text("TAX AMT", COL_TAXAMT, y + 6, { width: 54, align: "right" });
    doc.text("AMOUNT", COL_AMT, y + 6, { width: 60, align: "right" });

    y += tableHeaderH;
    hLine(doc, margin - 4, y, contentW + 8, cBorder);
  };

  // Row geometry. A row is 18pt for a one-line item name, plus 9pt when it has a note; each extra
  // wrapped line of the name (8pt) or of the note (6.5pt) adds its own height, so the next row
  // never starts over text that wrapped. `nameExtra` pushes the note below a wrapped name.
  const rowGeometry = (item: InvoicePDFData["lineItems"][number]) => {
    doc.fontSize(8).font("NotoSans");
    const nameExtra = Math.max(
      0,
      doc.heightOfString(item.itemName, { width: DESCW }) - doc.currentLineHeight(true),
    );
    const hasNote = !!(item.description && item.description.trim().length > 0);
    let noteH = 0;
    if (hasNote) {
      doc.fontSize(6.5).font("NotoSans");
      noteH = Math.max(9, doc.heightOfString(item.description!, { width: DESCW - 4 }));
    }
    return { hasNote, nameExtra, rowH: 18 + nameExtra + noteH };
  };

  // A header is never left at the foot of a page without its first row.
  ensureSpace(tableHeaderH + (data.lineItems[0] ? rowGeometry(data.lineItems[0]).rowH : 18));
  drawTableHeader();

  // Table rows
  //
  // Each row renders itemName as the primary bold-eligible line. If the
  // optional notes column (description) is non-empty, a second muted
  // sub-line is rendered immediately below at smaller size — the same
  // convention used for the thermal-receipt sub-line. Row height grows
  // to accommodate wrapped item names and notes so neighbouring rows don't overlap.
  data.lineItems.forEach((item, i) => {
    const { hasNote, nameExtra, rowH } = rowGeometry(item);
    if (ensureSpace(rowH)) drawTableHeader();
    if (i % 2 === 1) {
      filledRect(doc, margin - 4, y, contentW + 8, rowH, "#f9fafb");
    }
    const rowY = y + 5;

    doc.fontSize(8).fillColor(cSecondary).font("NotoSans");
    doc.text(`${i + 1}`, COL_IDX, rowY, { width: 16 });
    if (showHsn) {
      doc.fontSize(7).text(data.lineItemHsn?.[i] || "—", COL_HSN, rowY, { width: 44 });
    }
    doc.fontSize(8).text(item.itemName, COL_DESC, rowY, { width: DESCW });
    const qtyText = item.unit
      ? `${parseFloat(item.quantity).toLocaleString("en-IN")} ${item.unit}`
      : parseFloat(item.quantity).toLocaleString("en-IN");
    doc.text(qtyText, COL_QTY, rowY, { width: 36, align: "right" });
    doc.text(fmt(item.unitPrice), COL_RATE, rowY, { width: 62, align: "right" });
    doc.text(`${item.taxPercent}%`, COL_TAXPCT, rowY, { width: 28, align: "right" });
    doc.text(fmt(item.taxAmount), COL_TAXAMT, rowY, { width: 54, align: "right" });
    doc.font("NotoSans-Bold").text(fmt(item.totalAmount), COL_AMT, rowY, { width: 60, align: "right" });

    if (hasNote) {
      // Slightly indented muted secondary line under the item name. Uses
      // size 6.5 to match the existing tax-summary label convention.
      doc.fontSize(6.5).fillColor(cMuted).font("NotoSans")
        .text(item.description!, COL_DESC + 4, rowY + 10 + nameExtra, { width: DESCW - 4 });
    }

    y += rowH;
  });

  hLine(doc, margin - 4, y, contentW + 8, cBorder, 0.75);
  y += 1;

  // ── GST Breakdown table (only for registered, when tax > 0) ──
  if (gstMode && parseFloat(data.taxAmount) > 0) {
    const breakdown = buildGstBreakdown(data);

    // header 16, one 14pt row per rate (the closing rule and 4pt below are not counted)
    ensureSpace(16 + breakdown.length * 14);
    filledRect(doc, margin - 4, y, contentW * 0.62 + 8, 16, cHeaderBg);
    doc.fontSize(6.5).fillColor(cMuted).font("NotoSans-Bold")
      .text("TAX SUMMARY", margin, y + 4);

    // GST breakdown header columns
    const G1 = margin;
    const G2 = margin + 65;
    const G3 = margin + 150;
    const G4 = margin + 230;
    const _G5 = margin + 290;
    const GW = 70;

    doc.fontSize(6.5).fillColor(cMuted).font("NotoSans-Bold")
      .text("TAX RATE", G1 + 4, y + 4)
      .text("TAXABLE VALUE", G2, y + 4, { width: GW, align: "right" });

    if (sameState) {
      doc.text("CGST", G3, y + 4, { width: GW, align: "right" });
      doc.text("SGST", G4, y + 4, { width: GW, align: "right" });
    } else {
      doc.text("IGST", G3, y + 4, { width: GW, align: "right" });
    }

    y += 16;
    hLine(doc, margin - 4, y, contentW * 0.62 + 8, cBorder);

    doc.fontSize(7.5).fillColor(cSecondary).font("NotoSans");
    for (const row of breakdown) {
      doc.text(`GST @ ${row.rate}%`, G1 + 4, y + 3);
      doc.text(fmt(row.taxable), G2, y + 3, { width: GW, align: "right" });
      if (sameState) {
        doc.text(fmt(row.cgst), G3, y + 3, { width: GW, align: "right" });
        doc.text(fmt(row.sgst), G4, y + 3, { width: GW, align: "right" });
      } else {
        doc.text(fmt(row.igst), G3, y + 3, { width: GW, align: "right" });
      }
      y += 14;
    }

    hLine(doc, margin - 4, y, contentW * 0.62 + 8, cBorder);
    y += 4;
  }

  // ── Totals (right-aligned block) ─────────────────────────
  // We go back up to align totals with the right side of the table
  const totalsTop = y;
  // Re-position y for the bottom of totals after they are drawn

  const totalLabelX = margin + contentW * 0.6;
  const totalValX   = margin + contentW - 60;
  const totalLabelW = totalValX - totalLabelX - 8;

  function totalRow(label: string, value: string, bold = false, accent = false) {
    doc.fontSize(bold ? 9 : 8)
      .fillColor(accent ? cAccent : bold ? cPrimary : cMuted)
      .font(bold ? "NotoSans-Bold" : "NotoSans")
      .text(label, totalLabelX, y, { width: totalLabelW });
    doc.fontSize(bold ? 9 : 8)
      .fillColor(bold ? cPrimary : cSecondary)
      .font(bold ? "NotoSans-Bold" : "NotoSans")
      .text(fmt(value), totalValX, y, { width: 60, align: "right" });
    y += bold ? 16 : 13;
  }

  const hasDiscount = parseFloat(data.discountAmount) > 0;
  const hasTax = parseFloat(data.taxAmount) > 0;
  const roundOff = Math.round(parseFloat(data.totalAmount)) - parseFloat(data.totalAmount);
  const hasRoundOff = Math.abs(roundOff) > 0.005;
  const hasPaid = parseFloat(data.amountPaid) > 0;
  const hasBalanceDue = hasPaid && parseFloat(data.totalAmount) - parseFloat(data.amountPaid) > 0.005;
  // Rows: Taxable Value, Discount, tax (CGST + SGST, or IGST, or Tax), Round Off, rule + TOTAL,
  // Amount Paid, Balance Due. The rule and gap below the block (4 + 8) are not counted, so they
  // may fall into the bottom margin.
  const taxRows = hasTax ? (gstMode && sameState ? 2 : 1) : 0;
  const totalsH =
    13 * (1 + (hasDiscount ? 1 : 0) + taxRows + (hasRoundOff ? 1 : 0)) +
    5 + 16 +
    (hasPaid ? 13 : 0) + (hasBalanceDue ? 16 : 0);

  // Closing block geometry (the bank block and the terms | signatory block are drawn further down).
  const hasPaymentInfo = data.type === "sale" && (data.bankAccountNumber || data.upiId);
  const payRows =
    (data.bankAccountNumber
      ? (data.bankName ? 1 : 0) + 1 + (data.bankIfsc ? 1 : 0) + (data.bankAccountName ? 1 : 0)
      : 0) + (data.upiId ? 1 : 0);
  // header 20, then the bank / UPI rows (11pt each) or the QR slot (68 + 8), whichever is taller,
  // then 4pt and a rule + 1pt. Kept together on one page.
  const payBlockH = hasPaymentInfo ? 20 + Math.max(payRows * 11, 68 + 8) + 4 + 1 : 0;
  const bottomLeftW = contentW * 0.6;
  const bottomRightW = contentW - contentW * 0.6 - 4;

  // Signatory: "For", the business name, the signature rule and its label, 63pt in all.
  const sigW = bottomRightW - 8;
  const sigH = 63;
  const drawSignatory = (x: number, top: number): number => {
    doc.fontSize(7.5).fillColor(cMuted).font("NotoSans")
      .text("For", x, top, { width: sigW });
    doc.fontSize(8.5).fillColor(cPrimary).font("NotoSans-Bold")
      .text(data.businessName, x, top + 11, { width: sigW });

    const lineY = top + 50;
    hLine(doc, x, lineY, sigW - 4, cBorder);
    doc.fontSize(7).fillColor(cMuted).font("NotoSans")
      .text("Authorized Signatory", x, lineY + 3, { width: sigW });
    return lineY;
  };

  // Where the signatory goes. With terms or notes it sits in the closing block next to them. With
  // neither, that block is the signatory alone (88pt plus the footer), and on a lean invoice it
  // can be the one thing that does not fit: it would then be drawn on a page of its own, with the
  // footer. So when it does not fit below, it stands in the empty space to the left of the totals
  // instead (its rule level with the last totals row) and the closing block is dropped. If it fits
  // neither way, the totals move to a new page and take it with them. With a bank block the
  // closing page already has something on it, so that case is left to the usual page breaks (the
  // bank block and the signatory go to the next page together) unless only the signatory misses.
  const sigAlone = !data.termsAndConditions && !data.notes;
  let sigBeside = false;
  if (sigAlone) {
    const aboveClosing = totalsH + 12 + 19 + payBlockH; // totals + rule, amount in words, bank block
    const stackedFits = y + aboveClosing + 88 + 1 + footerH <= bottomY;
    const onlyClosingMisses = y + aboveClosing <= bottomY && !stackedFits;
    if (hasPaymentInfo ? onlyClosingMisses : !stackedFits) {
      if (y + Math.max(totalsH, sigH) + 12 + 19 + payBlockH + footerH <= bottomY) sigBeside = true;
      else if (y > margin) ensureSpace(Number.POSITIVE_INFINITY);
    }
  }

  ensureSpace(totalsH);

  // Subtotal = taxable value
  const taxableTotal = parseFloat(data.subtotal) - parseFloat(data.discountAmount);
  totalRow("Taxable Value", taxableTotal.toFixed(2));

  if (hasDiscount) {
    totalRow("Discount", data.discountAmount);
  }

  if (gstMode && hasTax) {
    if (sameState) {
      // Per line, odd paisa to CGST: the same split as the GST returns and the e-invoice.
      const [cgst, sgst] = splitDocumentGst(data.taxAmount, data.lineItems.map((li) => li.taxAmount));
      totalRow("CGST", cgst);
      totalRow("SGST", sgst);
    } else {
      totalRow("IGST", data.taxAmount);
    }
  } else if (hasTax) {
    totalRow("Tax", data.taxAmount);
  }

  // Round off
  if (hasRoundOff) {
    totalRow("Round Off", roundOff.toFixed(2));
  }

  hLine(doc, totalLabelX, y, 60 + totalLabelW + 8, cBorder);
  y += 5;

  totalRow("TOTAL", data.totalAmount, true, true);

  if (hasPaid) {
    totalRow("Amount Paid", data.amountPaid);
    const balance = parseFloat(data.totalAmount) - parseFloat(data.amountPaid);
    if (hasBalanceDue) totalRow("Balance Due", balance.toFixed(2), true);
  }

  if (sigBeside) {
    drawSignatory(margin + 4, totalsTop + Math.max(0, totalsH - sigH));
    y = Math.max(y, totalsTop + sigH);
  }

  y += 4;
  hLine(doc, margin - 4, y, contentW + 8, cBorder);
  y += 8;

  // ── Amount in words ───────────────────────────────────────
  ensureSpace(18 + 1);
  filledRect(doc, margin - 4, y, contentW + 8, 14, cBg);
  doc.fontSize(7.5).fillColor(cMuted).font("NotoSans-Bold")
    .text("Amount in words: ", margin, y + 3);
  const wordsLabelW = doc.widthOfString("Amount in words: ");
  doc.fontSize(7.5).fillColor(cPrimary).font("NotoSans")
    .text(numberToWords(parseFloat(data.totalAmount)), margin + wordsLabelW, y + 3,
      { width: contentW - wordsLabelW - 4 });
  y += 18;
  hLine(doc, margin - 4, y, contentW + 8, cBorder);
  y += 1;

  // ── Payment Info & Bank Details ───────────────────────────
  if (hasPaymentInfo) {
    const payLeft = margin;
    const _payRight = margin + contentW * 0.5 + 10;
    const payColW  = contentW * 0.5 - 10;

    ensureSpace(payBlockH);

    filledRect(doc, margin - 4, y, contentW + 8, 14, cHeaderBg);
    doc.fontSize(6.5).fillColor(cMuted).font("NotoSans-Bold")
      .text("BANK & PAYMENT DETAILS", payLeft, y + 4);
    hLine(doc, margin - 4, y + 14, contentW + 8, cBorder);
    y += 20;

    let bankY = y;
    const hasQr = !!data.upiQrDataUrl;
    const qrSize = 68;
    const textW = hasQr ? payColW - qrSize - 12 : payColW - 4;

    if (data.bankAccountNumber) {
      function bankRow(label: string, value: string) {
        doc.fontSize(7.5).fillColor(cMuted).font("NotoSans-Bold")
          .text(label, payLeft, bankY, { width: 44 });
        doc.font("NotoSans").fillColor(cSecondary)
          .text(value, payLeft + 44, bankY, { width: textW - 44 });
        bankY += 11;
      }
      if (data.bankName) bankRow("Bank:", data.bankName);
      bankRow("A/C No:", data.bankAccountNumber);
      if (data.bankIfsc) bankRow("IFSC:", data.bankIfsc);
      if (data.bankAccountName) bankRow("A/C Name:", data.bankAccountName);
    }

    if (data.upiId) {
      doc.fontSize(7.5).fillColor(cMuted).font("NotoSans-Bold")
        .text("UPI:", payLeft, bankY, { width: 44 });
      doc.font("NotoSans").fillColor(cSecondary)
        .text(data.upiId, payLeft + 44, bankY, { width: textW - 44 });
      bankY += 11;
    }

    if (hasQr && data.upiQrDataUrl) {
      const qrX = payLeft + payColW - qrSize;
      const qrYPos = y;
      try {
        const qrBuffer = Buffer.from(data.upiQrDataUrl.split(",")[1], "base64");
        doc.image(qrBuffer, qrX, qrYPos, { width: qrSize, height: qrSize });
        // Make the QR code area clickable — opens UPI payment app
        if (data.upiPayUrl) {
          doc.link(qrX, qrYPos, qrSize, qrSize, data.upiPayUrl);
        }
        const balance = parseFloat(data.totalAmount) - parseFloat(data.amountPaid);
        if (balance > 0) {
          const label = data.upiPayUrl ? "Scan or tap to pay" : "Scan to pay";
          doc.fontSize(6).fillColor(cMuted).font("NotoSans")
            .text(`${label} ${fmt(balance)}`, qrX, qrYPos + qrSize + 2,
              { width: qrSize, align: "center" });
        }
      } catch {
        // skip QR if image decoding fails
      }
    }

    y = Math.max(bankY, y + qrSize + 8) + 4;
    hLine(doc, margin - 4, y, contentW + 8, cBorder);
    y += 1;
  }

  // ── Terms & Notes | Signatory (two-column bottom) ─────────
  // (Dropped when the signatory already stands beside the totals: there are no terms or notes.)
  if (!sigBeside) {
    const bottomLeft  = margin;
    const bottomRight = margin + contentW * 0.6 + 4;

    // Block height: the header bar (14) plus the taller of the terms / notes column and the
    // signatory (82, down to the "Authorized Signatory" label), then 6pt and a rule + 1pt. Kept
    // together on one page, with the footer. The notes come last in the left column; their own text
    // height is only part of the advance when they run past that (long notes), in which case the
    // rule and the footer move below them. They used to be drawn over the rule and the footer.
    // Notes that end above the rule leave the block exactly as it always was.
    doc.fontSize(7).font("NotoSans");
    const termsColH =
      (data.termsAndConditions
        ? 11 + doc.heightOfString(data.termsAndConditions, { width: bottomLeftW }) + 8
        : 0) +
      (data.notes ? 11 : 0);
    const notesTextH = data.notes ? doc.heightOfString(data.notes, { width: bottomLeftW }) : 0;
    const ruleOffset = Math.max(14 + termsColH, 82) + 6;
    const notesOverrun = !!data.notes && 14 + termsColH + notesTextH > ruleOffset;
    const blockH = notesOverrun ? 14 + termsColH + notesTextH + 6 : ruleOffset;
    ensureSpace(blockH + 1 + footerH);
    const bottomStartY = y;

    filledRect(doc, margin - 4, y, contentW + 8, 14, cHeaderBg);
    hLine(doc, bottomRight, y, bottomRightW + 4, cBorder);
    doc.save();
    doc.strokeColor(cBorder).lineWidth(0.5)
      .moveTo(bottomRight, y).lineTo(bottomRight, y + (notesOverrun ? blockH - 8 : 80)).stroke();
    doc.restore();
    y += 14;
    hLine(doc, margin - 4, bottomStartY + 14, contentW + 8, cBorder);

    let termsY = y;
    if (data.termsAndConditions) {
      doc.fontSize(7).fillColor(cMuted).font("NotoSans-Bold")
        .text("Terms & Conditions", bottomLeft, termsY, { width: bottomLeftW });
      termsY += 11;
      doc.fontSize(7).fillColor(cMuted).font("NotoSans")
        .text(data.termsAndConditions, bottomLeft, termsY, { width: bottomLeftW });
      termsY += doc.heightOfString(data.termsAndConditions, { width: bottomLeftW }) + 8;
    }

    if (data.notes) {
      doc.fontSize(7).fillColor(cMuted).font("NotoSans-Bold")
        .text("Notes", bottomLeft, termsY, { width: bottomLeftW });
      termsY += 11;
      doc.fontSize(7).fillColor(cSecondary).font("NotoSans")
        .text(data.notes, bottomLeft, termsY, { width: bottomLeftW });
    }

    // Signatory (right)
    const sigLineY = drawSignatory(bottomRight + 4, bottomStartY + 14 + 4);

    y = notesOverrun ? termsY + notesTextH + 6 : Math.max(termsY, sigLineY + 14) + 6;
    hLine(doc, margin - 4, y, contentW + 8, cBorder);
    y += 1;
  }

  // ── Footer ────────────────────────────────────────────────
  const footerY = Math.min(y, pageH - margin);
  doc.fontSize(7).fillColor(cLight).font("NotoSans")
    .text("This is a computer-generated invoice and does not require a physical signature.",
      margin, footerY + 4, { width: contentW, align: "center" });
  if (!data.isPaidPlan) {
    doc.fontSize(5.5).font("NotoSans").fillColor("#b0b0b8")
      .text("Powered by hisaabo.in", margin, footerY + 16, { width: contentW, align: "center" });
  }
}

// ── A5 Landscape Invoice ───────────────────────────────────────
// Clean, two-column design for A5 landscape (595.28 x 419.53 pt)
// Sections flow top-to-bottom with clear visual hierarchy

function generateA5Invoice(doc: InstanceType<typeof PDFDocument>, data: InvoicePDFData) {
  const pageW   = 595.28; // A5 landscape width
  const pageH   = 419.53; // A5 landscape height
  const margin  = 28;
  const contentW = pageW - margin * 2;
  let y = margin;

  // Design tokens
  const cPrimary   = "#111827";
  const cSecondary = "#374151";
  const cMuted     = "#6b7280";
  const cLight     = "#9ca3af";
  const cAccent    = "#5b5bd6"; // indigo
  const cBorder    = "#e8e8f0";
  const cBg        = "#f4f4f8"; // very light lavender-grey
  const _cAccentBg = "#ededfb"; // lightest indigo wash

  const gstMode  = isGstRegistered(data);
  const titleLabel = getInvoiceTitle(data);

  // ── Pagination ────────────────────────────────────────────
  // Sections are placed by hand from the running `y`, and PDFKit's own auto-break is off for A5
  // (see generateInvoicePDF), so page breaks are decided here: before a block is drawn, from
  // the block's height. Heights below are each block's full `y` advance, so an invoice that fits
  // on one page never breaks.
  const bottomY = pageH - margin;
  const drawStripe = () => filledRect(doc, 0, 0, pageW, 3, cAccent);
  let pageNo = 1;
  // The footer (hairline, disclaimer and, on the free plan, the branding line) is kept with the
  // last block above it, so it never ends up alone on a page of its own. A one-page invoice has
  // no "Page X of N" stamp, so there its footer may also use the bottom margin (down to 12pt
  // from the edge); that stops a footer line alone from pushing the invoice onto a second page.
  const footerH = data.isPaidPlan ? 16 : 25;
  const onePageBottomY = pageH - 12;
  /**
   * Start a new page unless `h` more points fit above the bottom margin. `withFooter` is for the
   * last block, which has to leave room for the footer as well. Returns true on a break.
   */
  const ensureSpace = (h: number, withFooter = false): boolean => {
    const limit = withFooter && pageNo === 1 ? onePageBottomY : bottomY;
    if (y + h + (withFooter ? footerH : 0) <= limit) return false;
    doc.addPage();
    pageNo++;
    drawStripe();
    y = margin;
    return true;
  };

  // ── Thin accent stripe at the very top ───────────────────
  drawStripe();

  // ── SECTION 1: Two-column header ─────────────────────────
  // Left column: business info  |  Right column: invoice metadata
  const leftColW  = contentW * 0.52;
  const rightColW = contentW - leftColW - 12;
  const rightColX = margin + leftColW + 12;

  // Logo in the A5 header: 72×32 slot in the top-left with the business name
  // and legal name shifted right. PDFKit preserves aspect via `fit`.
  const A5_LOGO_W = 72;
  const A5_LOGO_H = 32;
  const A5_LOGO_GAP = 8;
  const a5HasLogo = drawLogo(doc, data.logoBuffer, margin, y, A5_LOGO_W, A5_LOGO_H);
  const a5TextX = a5HasLogo ? margin + A5_LOGO_W + A5_LOGO_GAP : margin;
  const a5TextW = leftColW - (a5HasLogo ? A5_LOGO_W + A5_LOGO_GAP : 0);

  // Left: Business name
  doc.fontSize(13).fillColor(cPrimary).font("NotoSans-Bold")
    .text(data.businessName, a5TextX, y, { width: a5TextW });
  // Height of the name beyond its first line, when it wraps (0 for a one-line name).
  const nameExtraH = Math.max(
    0,
    doc.heightOfString(data.businessName, { width: a5TextW }) - doc.currentLineHeight(true),
  );

  // Everything beneath the name starts at y + 16 (plus the name's wrapped lines): the legal name
  // when there is one, then the address lines, which move down by the legal name's own wrapped
  // height instead of being drawn over it.
  let leftY = a5HasLogo
    ? Math.max(y + 16, y + A5_LOGO_H + 4)
    : y + 16;
  leftY = Math.max(leftY, y + 16 + nameExtraH);

  if (data.businessLegalName && data.businessLegalName !== data.businessName) {
    // 13pt font renders at ~16pt line height; offset beneath the business name
    const legalY = y + 16 + nameExtraH;
    doc.fontSize(7).fillColor(cMuted).font("NotoSans")
      .text(data.businessLegalName, a5TextX, legalY, { width: a5TextW });
    const legalH = doc.heightOfString(data.businessLegalName, { width: a5TextW });
    // With a logo the address already starts below the logo box, so a short legal name changes nothing.
    leftY = Math.max(leftY, legalY + legalH + 1);
  }

  // Address lines — start below the logo when present so nothing overlaps.
  const addrLine = [data.businessAddress].filter(Boolean).join("");
  const cityLine = [data.businessCity, data.businessState, data.businessPincode].filter(Boolean).join(", ");
  if (addrLine) {
    doc.fontSize(7.5).fillColor(cSecondary).font("NotoSans")
      .text(addrLine, margin, leftY, { width: leftColW });
    leftY += 10;
  }
  if (cityLine) {
    doc.fontSize(7.5).fillColor(cSecondary).font("NotoSans")
      .text(cityLine, margin, leftY, { width: leftColW });
    leftY += 10;
  }
  if (data.businessPhone) {
    doc.fontSize(7.5).fillColor(cMuted).font("NotoSans")
      .text(`Ph: ${data.businessPhone}`, margin, leftY, { width: leftColW });
    leftY += 10;
  }
  if (data.businessEmail) {
    doc.fontSize(7.5).fillColor(cMuted).font("NotoSans")
      .text(data.businessEmail, margin, leftY, { width: leftColW });
    leftY += 10;
  }
  if (gstMode && data.businessGstin) {
    doc.fontSize(7.5).fillColor(cSecondary).font("NotoSans-Bold")
      .text(`GSTIN: ${data.businessGstin}`, margin, leftY, { width: leftColW });
    leftY += 10;
  }
  if (data.businessPan) {
    doc.fontSize(7.5).fillColor(cSecondary).font("NotoSans")
      .text(`PAN: ${data.businessPan}`, margin, leftY, { width: leftColW });
    leftY += 10;
  }

  // Right: Invoice title badge + metadata
  // Title badge pill
  const badgeH = 16;
  filledRect(doc, rightColX, y, rightColW, badgeH, cAccent);
  doc.fontSize(8.5).fillColor("#ffffff").font("NotoSans-Bold")
    .text(titleLabel, rightColX, y + 4, { width: rightColW, align: "center" });

  let rightY = y + badgeH + 6;

  // Meta rows: label right-aligned, value bold right-aligned
  const metaLabelX = rightColX;
  const metaValW   = rightColW;

  function metaLine(label: string, value: string) {
    doc.fontSize(7).fillColor(cMuted).font("NotoSans")
      .text(label, metaLabelX, rightY, { width: metaValW - 2, align: "right" });
    rightY += 9;
    doc.fontSize(8).fillColor(cPrimary).font("NotoSans-Bold")
      .text(value, metaLabelX, rightY, { width: metaValW, align: "right" });
    rightY += 11;
  }

  metaLine("INVOICE NUMBER", data.invoiceNumber);
  metaLine("DATE", fmtDate(data.invoiceDate));
  if (data.dueDate) metaLine("DUE DATE", fmtDate(data.dueDate));

  // Advance the main y cursor past whichever column is taller
  y = Math.max(leftY, rightY) + 4;

  // Full-width divider
  hLine(doc, margin, y, contentW, cBorder);
  y += 8;

  // ── SECTION 2: Bill To ───────────────────────────────────
  doc.fontSize(6.5).fillColor(cAccent).font("NotoSans-Bold")
    .text("BILL TO", margin, y);
  y += 8;

  doc.fontSize(9).fillColor(cPrimary).font("NotoSans-Bold")
    .text(data.partyName, margin, y, { width: contentW * 0.6 });

  // Party details in two sub-columns
  let partyY = y + 12;
  const partyAddrParts: string[] = [];
  if (data.partyBillingAddress) partyAddrParts.push(data.partyBillingAddress);
  const partyCity = [data.partyCity, data.partyState].filter(Boolean).join(", ");
  if (partyCity) partyAddrParts.push(partyCity);

  for (const line of partyAddrParts) {
    doc.fontSize(7.5).fillColor(cSecondary).font("NotoSans")
      .text(line, margin, partyY, { width: contentW * 0.55 });
    partyY += 10;
  }

  // Party contact on the right side of bill-to row
  let partyRY = y + 12;
  const partyRX = margin + contentW * 0.6 + 8;
  const partyRW = contentW * 0.4 - 8;
  if (data.partyPhone) {
    doc.fontSize(7.5).fillColor(cSecondary).font("NotoSans")
      .text(`Ph: ${data.partyPhone}`, partyRX, partyRY, { width: partyRW });
    partyRY += 10;
  }
  if (data.partyEmail) {
    doc.fontSize(7.5).fillColor(cMuted).font("NotoSans")
      .text(data.partyEmail, partyRX, partyRY, { width: partyRW });
    partyRY += 10;
  }
  if (gstMode && data.partyGstin) {
    doc.fontSize(7.5).fillColor(cSecondary).font("NotoSans-Bold")
      .text(`GSTIN: ${data.partyGstin}`, partyRX, partyRY, { width: partyRW });
    partyRY += 10;
  }

  y = Math.max(partyY, partyRY) + 4;
  hLine(doc, margin, y, contentW, cBorder);
  y += 1;

  // ── SECTION 3: Items table ───────────────────────────────
  const showHsn = gstMode && data.lineItemHsn?.some(h => h);

  // Column layout for A5 landscape (539pt content width)
  // #(14) | HSN?(40) | Description(flex) | Qty(34) | Rate(62) | Tax(32) | Amount(62)
  const C_IDX   = margin;
  const C_HSN   = C_IDX + 18;
  const C_DESC  = showHsn ? C_HSN + 42 : C_IDX + 18;
  const C_AMT   = margin + contentW - 60;
  const C_TAX   = C_AMT - 36;
  const C_RATE  = C_TAX - 64;
  const C_QTY   = C_RATE - 36;
  const C_DESCW = C_QTY - C_DESC - 6;

  // Table header — redrawn at the top of every page the table continues onto
  const tableHdrH = 18;
  const drawTableHeader = () => {
    filledRect(doc, margin, y, contentW, tableHdrH, cBg);

    doc.fontSize(6.5).fillColor(cMuted).font("NotoSans-Bold");
    doc.text("#", C_IDX, y + 5, { width: 14 });
    if (showHsn) doc.text("HSN/SAC", C_HSN, y + 5, { width: 40 });
    doc.text("DESCRIPTION", C_DESC, y + 5, { width: C_DESCW });
    doc.text("QTY", C_QTY, y + 5, { width: 34, align: "right" });
    doc.text("RATE", C_RATE, y + 5, { width: 62, align: "right" });
    doc.text("TAX", C_TAX, y + 5, { width: 34, align: "right" });
    doc.text("AMOUNT", C_AMT, y + 5, { width: 60, align: "right" });

    y += tableHdrH;
    hLine(doc, margin, y, contentW, cBorder);
  };

  // Row geometry. A row is 17pt for a one-line item name, plus 9pt when it has a note; each extra
  // wrapped line of the name (8pt) or of the note (6.5pt) adds its own height, so the next row
  // never starts over text that wrapped. `nameExtra` pushes the note below a wrapped name.
  const rowGeometry = (item: InvoicePDFData["lineItems"][number]) => {
    doc.fontSize(8).font("NotoSans");
    const nameExtra = Math.max(
      0,
      doc.heightOfString(item.itemName, { width: C_DESCW }) - doc.currentLineHeight(true),
    );
    const hasNote = !!(item.description && item.description.trim().length > 0);
    let noteH = 0;
    if (hasNote) {
      doc.fontSize(6.5).font("NotoSans");
      noteH = Math.max(9, doc.heightOfString(item.description!, { width: C_DESCW - 4 }));
    }
    return { hasNote, nameExtra, rowH: 17 + nameExtra + noteH };
  };

  // A header is never left at the foot of a page without its first row.
  ensureSpace(tableHdrH + (data.lineItems[0] ? rowGeometry(data.lineItems[0]).rowH : 17));
  drawTableHeader();

  data.lineItems.forEach((item, i) => {
    const { hasNote, nameExtra, rowH } = rowGeometry(item);
    if (ensureSpace(rowH)) drawTableHeader();
    if (i % 2 === 1) {
      filledRect(doc, margin, y, contentW, rowH, "#fafafc");
    }
    const rowY = y + 4;

    doc.fontSize(8).fillColor(cSecondary).font("NotoSans");
    doc.text(`${i + 1}`, C_IDX, rowY, { width: 14 });
    if (showHsn) {
      doc.fontSize(7).text(data.lineItemHsn?.[i] || "—", C_HSN, rowY, { width: 40 });
    }
    doc.fontSize(8).text(item.itemName, C_DESC, rowY, { width: C_DESCW });
    const qtyTextA5 = item.unit
      ? `${parseFloat(item.quantity).toLocaleString("en-IN")} ${item.unit}`
      : parseFloat(item.quantity).toLocaleString("en-IN");
    doc.text(qtyTextA5, C_QTY, rowY, { width: 34, align: "right" });
    doc.text(fmt(item.unitPrice), C_RATE, rowY, { width: 62, align: "right" });
    doc.text(`${item.taxPercent}%`, C_TAX, rowY, { width: 34, align: "right" });
    doc.font("NotoSans-Bold").text(fmt(item.totalAmount), C_AMT, rowY, { width: 60, align: "right" });

    if (hasNote) {
      doc.fontSize(6.5).fillColor(cMuted).font("NotoSans")
        .text(item.description!, C_DESC + 4, rowY + 10 + nameExtra, { width: C_DESCW - 4 });
    }

    y += rowH;
    hLine(doc, margin, y, contentW, cBorder, 0.3);
  });

  hLine(doc, margin, y, contentW, cBorder, 0.75);
  y += 8;

  // ── SECTION 4: Totals (right column) + Amount in words (left column) ──
  // Both sit side-by-side so they never overlap
  const hasDiscount = parseFloat(data.discountAmount) > 0;
  const hasTax = parseFloat(data.taxAmount) > 0;
  const hasPaid = parseFloat(data.amountPaid) > 0;
  const hasBalanceDue = hasPaid && parseFloat(data.totalAmount) - parseFloat(data.amountPaid) > 0.005;
  const totalsH =
    11 + (hasDiscount ? 11 : 0) + (hasTax ? 11 : 0) + // Subtotal, Discount, Tax
    4 + 13 +                                          // rule, TOTAL
    (hasPaid ? 11 : 0) + (hasBalanceDue ? 13 : 0);    // Amount Paid, Balance Due

  // Column geometry shared by the totals, the amount in words and the signatory
  const totLabelX = margin + contentW * 0.58;
  const totValW   = 62;
  const totValX   = margin + contentW - totValW;
  const totLabelW = totValX - totLabelX - 8;
  const wordsText = numberToWords(parseFloat(data.totalAmount));

  const hasPaymentInfo = data.type === "sale" && (data.bankAccountNumber || data.upiId);
  const hasNotesBlock = !!(data.notes || data.termsAndConditions);

  // Signatory: "For", the name (two lines), the signature rule and its label, 50pt in all. It
  // always occupies ~110pt: at the right of section 5 (under the totals), or, when it would not
  // fit there, beside the totals (see below).
  const sigColW = 110;
  const sigH = 50;
  const drawSignatory = (x: number, top: number): number => {
    doc.fontSize(7).fillColor(cMuted).font("NotoSans")
      .text("For", x, top, { width: sigColW });
    doc.fontSize(8.5).fillColor(cPrimary).font("NotoSans-Bold")
      .text(data.businessName, x, top + 10, { width: sigColW });

    const lineY = top + 36;
    hLine(doc, x, lineY, sigColW - 4, cBorder);
    doc.fontSize(6.5).fillColor(cMuted).font("NotoSans")
      .text("Authorized Signatory", x, lineY + 3, { width: sigColW });
    return lineY;
  };

  // Where the signatory goes when section 5 holds nothing else. Under the totals needs another
  // 54pt (and the footer), which a lean invoice often lacks by a few points, and the signatory
  // would then sit on a page of its own with the footer. In that case it goes beside the totals
  // instead: the amount in words narrows to make room, and the signatory stands between it and
  // the totals, its rule level with the last totals row. If it fits neither way, the totals move
  // to a new page and take the signatory with them.
  const sigBesideX = totLabelX - 12 - sigColW;
  const wordsBesideW = sigBesideX - 10 - margin;
  let sigBeside = false;
  if (!hasPaymentInfo) {
    doc.fontSize(7.5).font("NotoSans");
    const wordsBesideH = 10 + doc.heightOfString(wordsText, { width: wordsBesideW });
    const fits = (h: number) =>
      y + h + (hasNotesBlock ? 0 : footerH) <= (!hasNotesBlock && pageNo === 1 ? onePageBottomY : bottomY);
    // totals + their rule and gap (14), then the signatory and 4pt
    if (!fits(Math.max(totalsH, 30) + 14 + sigH + 4)) {
      if (fits(Math.max(totalsH, sigH, wordsBesideH) + 4)) sigBeside = true;
      else if (y > margin) ensureSpace(Number.POSITIVE_INFINITY);
    }
  }

  // The words column is a heading plus two lines (30). Only the text counts: the rule and gap
  // below the block (6 + 8) are not, so they may fall into the bottom margin.
  ensureSpace(Math.max(totalsH, 30));
  const totBlockStartY = y;

  // Right column: totals
  let totY = totBlockStartY;

  function totRow(label: string, value: string, bold = false, accent = false) {
    doc.fontSize(bold ? 8.5 : 7.5)
      .fillColor(accent ? cAccent : bold ? cPrimary : cMuted)
      .font(bold ? "NotoSans-Bold" : "NotoSans")
      .text(label, totLabelX, totY, { width: totLabelW });
    doc.fontSize(bold ? 8.5 : 7.5)
      .fillColor(bold ? cPrimary : cSecondary)
      .font(bold ? "NotoSans-Bold" : "NotoSans")
      .text(fmt(value), totValX, totY, { width: totValW, align: "right" });
    totY += bold ? 13 : 11;
  }

  totRow("Subtotal", data.subtotal);
  if (hasDiscount) totRow("Discount", `-${data.discountAmount}`);
  if (hasTax) totRow("Tax", data.taxAmount);

  hLine(doc, totLabelX, totY, totLabelW + totValW + 8, cBorder);
  totY += 4;
  totRow("TOTAL", data.totalAmount, true, true);

  if (hasPaid) {
    totRow("Amount Paid", data.amountPaid);
    const balance = parseFloat(data.totalAmount) - parseFloat(data.amountPaid);
    if (hasBalanceDue) totRow("Balance Due", balance.toFixed(2), true);
  }

  // Left column: amount in words — uses the same vertical band, never overlaps
  const wordsColW = sigBeside ? wordsBesideW : totLabelX - margin - 10;
  let wordsY = totBlockStartY;

  doc.fontSize(6.5).fillColor(cMuted).font("NotoSans-Bold")
    .text("AMOUNT IN WORDS", margin, wordsY, { width: wordsColW });
  wordsY += 10;
  doc.fontSize(7.5).fillColor(cSecondary).font("NotoSans")
    .text(wordsText, margin, wordsY, { width: wordsColW });

  if (sigBeside) {
    // Beside the totals: no divider (the footer, or the notes block, draws its own rule below)
    drawSignatory(sigBesideX, totBlockStartY + Math.max(0, totalsH - sigH));
    y = Math.max(
      totY,
      totBlockStartY + sigH,
      wordsY + doc.heightOfString(wordsText, { width: wordsColW }),
    ) + 4;
  } else {
    // Advance past the taller of the two columns
    y = Math.max(totY, wordsY + 20) + 6;
    hLine(doc, margin, y, contentW, cBorder);
    y += 8;
  }

  // ── SECTION 5: Payment details + Signatory ───────────────

  // Three sub-columns: payment text | QR code | signatory
  const hasQr  = hasPaymentInfo && !!data.upiQrDataUrl;
  const qrSize = 54;

  // Signatory at the rightmost ~110pt
  const sigColX  = margin + contentW - sigColW;

  // QR (if present) sits just left of signatory
  const qrColX   = hasQr ? sigColX - qrSize - 8 : sigColX;
  const payTextW = hasQr ? qrColX - margin - 4 : sigColX - margin - 8;

  // This block is the payment column (label + rows, or the QR code when that is taller) beside
  // the signatory (50pt), then 4pt. It stays together on one page, and with the footer when it
  // is the last block.
  const payRows = hasPaymentInfo
    ? (data.upiId ? 1 : 0) +
      (data.bankAccountNumber ? (data.bankName ? 1 : 0) + 1 + (data.bankIfsc ? 1 : 0) : 0)
    : 0;
  const payColH = hasPaymentInfo ? Math.max(10 + payRows * 11, hasQr ? qrSize + 10 : 0) + 2 : 0;
  // (Skipped when the signatory already stands beside the totals: there is nothing else here.)
  if (!sigBeside) ensureSpace(Math.max(payColH, 50) + 4, !hasNotesBlock);

  // Capture y at the start of section 5 so the signatory can anchor here
  const sec5StartY = y;

  if (hasPaymentInfo) {
    // Section label
    doc.fontSize(6.5).fillColor(cAccent).font("NotoSans-Bold")
      .text("PAYMENT DETAILS", margin, y);
    y += 10;

    let payY = y;

    if (data.upiId) {
      doc.fontSize(7).fillColor(cMuted).font("NotoSans-Bold")
        .text("UPI", margin, payY, { width: 20 });
      doc.fontSize(7.5).fillColor(cSecondary).font("NotoSans")
        .text(data.upiId, margin + 22, payY, { width: payTextW - 22 });
      payY += 11;
    }

    if (data.bankAccountNumber) {
      if (data.bankName) {
        doc.fontSize(7).fillColor(cMuted).font("NotoSans-Bold")
          .text("BANK", margin, payY, { width: 22 });
        doc.fontSize(7.5).fillColor(cSecondary).font("NotoSans")
          .text(data.bankName, margin + 24, payY, { width: payTextW - 24 });
        payY += 11;
      }
      doc.fontSize(7).fillColor(cMuted).font("NotoSans-Bold")
        .text("A/C", margin, payY, { width: 22 });
      doc.fontSize(7.5).fillColor(cSecondary).font("NotoSans")
        .text(data.bankAccountNumber, margin + 24, payY, { width: payTextW - 24 });
      payY += 11;
      if (data.bankIfsc) {
        doc.fontSize(7).fillColor(cMuted).font("NotoSans-Bold")
          .text("IFSC", margin, payY, { width: 22 });
        doc.fontSize(7.5).fillColor(cSecondary).font("NotoSans")
          .text(data.bankIfsc, margin + 24, payY, { width: payTextW - 24 });
        payY += 11;
      }
    }

    // QR code — anchored to sec5StartY so it doesn't shift with the text
    if (hasQr && data.upiQrDataUrl) {
      try {
        const qrBuffer = Buffer.from(data.upiQrDataUrl.split(",")[1], "base64");
        doc.image(qrBuffer, qrColX, sec5StartY, { width: qrSize, height: qrSize });
        // Make the QR code area clickable — opens UPI payment app
        if (data.upiPayUrl) {
          doc.link(qrColX, sec5StartY, qrSize, qrSize, data.upiPayUrl);
        }
        const balance = parseFloat(data.totalAmount) - parseFloat(data.amountPaid);
        if (balance > 0) {
          const label = data.upiPayUrl ? "Scan or tap to pay" : "Scan to pay";
          doc.fontSize(5.5).fillColor(cMuted).font("NotoSans")
            .text(`${label} ${fmt(balance)}`, qrColX, sec5StartY + qrSize + 2,
              { width: qrSize, align: "center" });
        }
      } catch {
        // skip QR if image decoding fails
      }
    }

    y = Math.max(payY, hasQr ? sec5StartY + qrSize + 10 : sec5StartY) + 2;
  }

  // Signatory block — anchored at the start of section 5 (unless it stands beside the totals)
  if (!sigBeside) {
    const sigLineY = drawSignatory(sigColX, sec5StartY);
    y = Math.max(y, sigLineY + 14) + 4;
  }

  // ── SECTION 6: Notes / Terms ─────────────────────────────
  if (hasNotesBlock) {
    const notesW = contentW * 0.7;
    // Measured up front (same font and width as drawn below) so the block moves to the next page
    // as a whole, with the footer, instead of being cut.
    doc.fontSize(7).font("NotoSans");
    const termsH = data.termsAndConditions
      ? 9 + doc.heightOfString(data.termsAndConditions, { width: notesW }) + 4
      : 0;
    const notesH = data.notes ? 9 + doc.heightOfString(data.notes, { width: notesW }) + 4 : 0;
    // On a fresh page the block starts at the margin, without the divider or the 6pt gap.
    if (!ensureSpace(6 + termsH + notesH, true)) {
      hLine(doc, margin, y, contentW, cBorder);
      y += 6;
    }
    if (data.termsAndConditions) {
      doc.fontSize(6.5).fillColor(cMuted).font("NotoSans-Bold")
        .text("Terms & Conditions", margin, y, { width: notesW });
      y += 9;
      doc.fontSize(7).fillColor(cMuted).font("NotoSans")
        .text(data.termsAndConditions, margin, y, { width: notesW });
      y += doc.heightOfString(data.termsAndConditions, { width: notesW }) + 4;
    }
    if (data.notes) {
      doc.fontSize(6.5).fillColor(cMuted).font("NotoSans-Bold")
        .text("Notes", margin, y, { width: notesW });
      y += 9;
      doc.fontSize(7).fillColor(cSecondary).font("NotoSans")
        .text(data.notes, margin, y, { width: notesW });
      y += doc.heightOfString(data.notes, { width: notesW }) + 4;
    }
  }

  // ── Footer ────────────────────────────────────────────────
  const footerY = Math.min(y + 4, pageH - 10);
  hLine(doc, margin, footerY, contentW, cBorder, 0.5);
  doc.fontSize(6.5).fillColor(cLight).font("NotoSans")
    .text("This is a computer-generated invoice.", margin, footerY + 4,
      { width: contentW, align: "center" });
  if (!data.isPaidPlan) {
    doc.fontSize(5.5).font("NotoSans").fillColor("#b0b0b8")
      .text("Powered by hisaabo.in", margin, footerY + 14, { width: contentW, align: "center" });
  }
}

// ── Thermal Receipt (80mm) ─────────────────────────────────────

/** Lays the receipt out on `doc` and returns where the content ends (the final `y`, in points). */
function generateThermalReceipt(doc: InstanceType<typeof PDFDocument>, data: InvoicePDFData): number {
  const pageW = 226; // ~80mm at 72 DPI
  const margin = 8;
  const contentW = pageW - margin * 2;
  let y = margin;

  const colorBlack = "#000000";
  const colorGray = "#555555";

  const gstMode = isGstRegistered(data);
  const sameState = isSameState(data);

  // Vector rule — no Unicode box-drawing characters that render as squares
  function separator() {
    doc.save();
    doc.strokeColor("#bbbbbb").lineWidth(0.5)
      .moveTo(margin, y).lineTo(margin + contentW, y).stroke();
    doc.restore();
    y += 6;
  }

  // ── Header ───────────────────────────────────────────────────
  // Optional logo centered above the business name. Thermal receipts are
  // narrow (80mm ≈ 226pt), so the slot is wide-but-short; wide logos render
  // well, tall logos are gently scaled down. Skipped entirely when absent.
  const THERMAL_LOGO_W = 120;
  const THERMAL_LOGO_H = 40;
  const thermalLogoX = margin + (contentW - THERMAL_LOGO_W) / 2;
  if (drawLogo(doc, data.logoBuffer, thermalLogoX, y, THERMAL_LOGO_W, THERMAL_LOGO_H, "center")) {
    y += THERMAL_LOGO_H + 4;
  }

  const headerName = data.businessName.toUpperCase();
  doc.fontSize(10).fillColor(colorBlack).font("NotoSans-Bold")
    .text(headerName, margin, y, { width: contentW, align: "center" });
  // A name too long for one line wraps; what follows moves down by the wrapped lines.
  y += 14 + Math.max(
    0,
    doc.heightOfString(headerName, { width: contentW }) - doc.currentLineHeight(true),
  );

  if (data.businessAddress) {
    doc.fontSize(6).fillColor(colorGray).font("NotoSans")
      .text(data.businessAddress, margin, y, { width: contentW, align: "center" });
    y += 9;
  }

  const cityLine = [data.businessCity, data.businessState].filter(Boolean).join(", ");
  if (cityLine) {
    doc.fontSize(6).fillColor(colorGray).font("NotoSans")
      .text(cityLine, margin, y, { width: contentW, align: "center" });
    y += 9;
  }

  if (data.businessPhone) {
    doc.fontSize(6).fillColor(colorGray).font("NotoSans")
      .text(`Ph: ${data.businessPhone}`, margin, y, { width: contentW, align: "center" });
    y += 9;
  }

  if (gstMode && data.businessGstin) {
    doc.fontSize(6).fillColor(colorBlack).font("NotoSans-Bold")
      .text(`GSTIN: ${data.businessGstin}`, margin, y, { width: contentW, align: "center" });
    y += 9;
  }

  y += 4;
  separator();

  // ── Invoice info ─────────────────────────────────────────────
  // GST-registered businesses get TAX INVOICE / BILL OF SUPPLY;
  // unregistered businesses get plain INVOICE
  const thermalTitle = gstMode
    ? getInvoiceTitle(data)
    : (data.type === "purchase" ? "PURCHASE INVOICE" : "INVOICE");

  doc.fontSize(8).fillColor(colorBlack).font("NotoSans-Bold")
    .text(thermalTitle, margin, y, { width: contentW, align: "center" });
  y += 12;

  doc.fontSize(6).font("NotoSans").fillColor(colorBlack);
  doc.text(`No: ${data.invoiceNumber}`, margin, y);
  doc.text(fmtDate(data.invoiceDate), margin, y, { width: contentW, align: "right" });
  y += 9;

  doc.text(`To: ${data.partyName}`, margin, y, { width: contentW });
  y += 9;

  if (data.partyGstin) {
    doc.fontSize(6).fillColor(colorGray).font("NotoSans")
      .text(`GSTIN: ${data.partyGstin}`, margin, y);
    y += 9;
  }

  separator();

  // ── Items header ─────────────────────────────────────────────
  doc.fontSize(6).font("NotoSans-Bold").fillColor(colorBlack);
  doc.text("ITEM", margin, y);
  doc.text("QTY", margin + contentW * 0.5, y, { width: 30, align: "right" });
  doc.text("AMT", margin + contentW * 0.7, y, { width: contentW * 0.3, align: "right" });
  y += 8;
  separator();

  // ── Line items ───────────────────────────────────────────────
  for (let i = 0; i < data.lineItems.length; i++) {
    const item = data.lineItems[i];
    const nameW = contentW * 0.48;

    doc.fontSize(6).font("NotoSans").fillColor(colorBlack)
      .text(item.itemName, margin, y, { width: nameW });
    const nameH = doc.heightOfString(item.itemName, { width: nameW });

    const qtyTextThermal = item.unit
      ? `${parseFloat(item.quantity).toString()} ${item.unit}`
      : parseFloat(item.quantity).toString();
    doc.fontSize(6).font("NotoSans")
      .text(qtyTextThermal, margin + contentW * 0.5, y, { width: 30, align: "right" });
    doc.fontSize(6).font("NotoSans")
      .text(fmt(item.totalAmount), margin + contentW * 0.7, y, { width: contentW * 0.3, align: "right" });

    y += Math.max(nameH, 8) + 1;

    // Optional free-text notes line, indented and muted. Skipped when null
    // or empty so receipts stay compact.
    if (item.description && item.description.trim().length > 0) {
      doc.fontSize(5).fillColor(colorGray).font("NotoSans")
        .text(item.description, margin + 4, y, { width: contentW - 4 });
      y += doc.heightOfString(item.description, { width: contentW - 4 }) + 1;
    }

    // Sub-line: HSN (if GST mode) + rate + tax
    let subLine = `@ ${fmt(item.unitPrice)} + ${item.taxPercent}% tax`;
    if (gstMode && data.lineItemHsn?.[i]) {
      subLine = `HSN: ${data.lineItemHsn[i]}  ` + subLine;
    }
    doc.fontSize(5).fillColor(colorGray).font("NotoSans")
      .text(subLine, margin + 4, y);
    y += 9;
  }

  separator();

  // ── Totals ───────────────────────────────────────────────────
  // NotoSans used throughout so fmt() ₹ symbol renders correctly
  function totalLine(label: string, value: string, bold = false) {
    const fs = bold ? 8 : 6;
    const font = bold ? "NotoSans-Bold" : "NotoSans";
    doc.fontSize(fs).font(font).fillColor(colorBlack)
      .text(label, margin, y);
    doc.fontSize(fs).font(font).fillColor(colorBlack)
      .text(fmt(value), margin, y, { width: contentW, align: "right" });
    y += bold ? 12 : 9;
  }

  totalLine("Subtotal", data.subtotal);

  if (gstMode && parseFloat(data.taxAmount) > 0) {
    // Show CGST/SGST or IGST breakdown for GST-registered businesses
    const breakdown = buildGstBreakdown(data);
    for (const row of breakdown) {
      if (sameState) {
        if (row.cgst > 0) {
          totalLine(`CGST (${parseFloat(row.rate) / 2}%)`, row.cgst.toFixed(2));
          totalLine(`SGST (${parseFloat(row.rate) / 2}%)`, row.sgst.toFixed(2));
        }
      } else {
        if (row.igst > 0) {
          totalLine(`IGST (${row.rate}%)`, row.igst.toFixed(2));
        }
      }
    }
  } else {
    totalLine("Tax", data.taxAmount);
  }

  if (parseFloat(data.discountAmount) > 0) {
    totalLine("Discount", `-${data.discountAmount}`);
  }

  separator();
  totalLine("TOTAL", data.totalAmount, true);

  if (parseFloat(data.amountPaid) > 0) {
    totalLine("Paid", data.amountPaid);
    const balance = parseFloat(data.totalAmount) - parseFloat(data.amountPaid);
    if (balance > 0) totalLine("Balance Due", balance.toFixed(2), true);
  }

  separator();

  // ── Notes ────────────────────────────────────────────────────
  if (data.notes) {
    doc.fontSize(5).fillColor(colorGray).font("NotoSans")
      .text(data.notes, margin, y, { width: contentW, align: "center" });
    y += doc.heightOfString(data.notes, { width: contentW }) + 6;
  }

  // ── Footer ───────────────────────────────────────────────────
  doc.fontSize(5).fillColor(colorGray).font("NotoSans")
    .text("Thank you for your business!", margin, y, { width: contentW, align: "center" });
  y += 8;
  doc.text("Computer generated invoice", margin, y, { width: contentW, align: "center" });
  y += 8;
  if (!data.isPaidPlan) {
    doc.fontSize(5).font("NotoSans").fillColor("#b0b0b0")
      .text("hisaabo.in", margin, y, { width: contentW, align: "center" });
    y += 8;
  } else {
    y += 4;
  }
  return y;
}

// ── Status stamp ──────────────────────────────────────────────
// Renders a diagonal watermark-style stamp (PAID, OVERDUE, etc.) on the page.
// Drawn with very low opacity so it doesn't impede readability.

function renderStatusStamp(
  doc: InstanceType<typeof PDFDocument>,
  status: string,
  pageWidth: number,
  pageHeight: number
) {
  const stampConfig: Record<string, { text: string; color: string }> = {
    paid:      { text: "PAID",      color: "#10b981" },
    partial:   { text: "PARTIAL",   color: "#f59e0b" },
    overdue:   { text: "OVERDUE",   color: "#ef4444" },
    cancelled: { text: "CANCELLED", color: "#9ca3af" },
    draft:     { text: "DRAFT",     color: "#9ca3af" },
  };

  const config = stampConfig[status];
  if (!config) return; // sent, unfulfilled — no stamp

  doc.save();

  // Translate to page center, then rotate
  const centerX = pageWidth / 2;
  const centerY = pageHeight / 2;
  doc.translate(centerX, centerY);
  doc.rotate(-30);

  // Font size scales with page width: A4/A5 get 48pt, thermal gets 22pt
  const fontSize = pageWidth > 400 ? 48 : pageWidth > 300 ? 36 : 22;
  doc.font("NotoSans-Bold").fontSize(fontSize);

  const charSpacing = fontSize * 0.15;
  // Measure with character spacing included so the width constraint doesn't clip
  const baseWidth  = doc.widthOfString(config.text);
  const textWidth  = baseWidth + charSpacing * (config.text.length - 1);
  const textHeight = fontSize;
  const padding    = 16;

  // Border rectangle — stamp border effect
  doc
    .rect(
      -textWidth / 2 - padding,
      -textHeight / 2 - padding / 2,
      textWidth + padding * 2,
      textHeight + padding
    )
    .lineWidth(2.5)
    .strokeOpacity(0.12)
    .strokeColor(config.color)
    .stroke();

  // Stamp text — width must accommodate character spacing to prevent wrapping
  doc
    .fillColor(config.color)
    .fillOpacity(0.10)
    .text(config.text, -textWidth / 2, -textHeight / 2, {
      width: textWidth + padding,
      align: "center",
      characterSpacing: charSpacing,
      lineBreak: false,
    });

  doc.restore();
}

// ── Public API ─────────────────────────────────────────────────

/** Register Noto Sans (supports ₹ and all Indic scripts). */
function registerFonts(doc: InstanceType<typeof PDFDocument>) {
  doc.registerFont("NotoSans", FONT_REGULAR);
  doc.registerFont("NotoSans-Bold", FONT_BOLD);
}

/**
 * Height in points a thermal receipt needs: the receipt laid out once on a scratch page (never
 * written out) that is far taller than any receipt, so nothing paginates, plus the bottom margin.
 */
function measureThermalHeight(data: InvoicePDFData): number {
  const margin = 8;
  const scratch = new PDFDocument({
    size: [226, 14400],
    margins: { top: margin, left: margin, right: margin, bottom: margin },
  });
  registerFonts(scratch);
  return Math.ceil(generateThermalReceipt(scratch, data) + margin);
}

export function generateInvoicePDF(data: InvoicePDFData, format: PDFFormat = "a5"): InstanceType<typeof PDFDocument> {
  let docSize: string | number[];
  let docMargin: number;

  if (format === "a4") {
    docSize = "A4";
    docMargin = 36;
  } else if (format === "a5") {
    docSize = [595.28, 419.53]; // A5 landscape (width × height)
    docMargin = 28;
  } else {
    // Thermal: calculate height dynamically to avoid large blank space.
    // Estimate based on fixed chrome (~200pt) plus per-item rows (~30pt each),
    // optional GSTIN line, GST tax breakdown lines, notes, and paid/balance lines.
    const gstMode = data.gstRegistrationType === "regular" || data.gstRegistrationType === "composition";
    const taxBreakdownLines = gstMode && parseFloat(data.taxAmount) > 0
      ? new Set(data.lineItems.map((li) => li.taxPercent)).size * 2 // CGST+SGST per rate
      : 0;
    const estimatedHeight =
      200 +
      data.lineItems.length * 30 +
      (gstMode && data.businessGstin ? 10 : 0) +
      taxBreakdownLines * 9 +
      (parseFloat(data.discountAmount) > 0 ? 9 : 0) +
      (parseFloat(data.amountPaid) > 0 ? 18 : 0) +
      (data.notes ? 20 : 0) +
      // Logo slot: fixed 40pt box + 4pt bottom gap, only when a logo is set
      (data.logoBuffer && data.logoBuffer.length > 0 ? 44 : 0);
    // The estimate is only a floor. Its fixed ~30pt per item is too small once item names or notes
    // wrap, or there are several GST rates, and a receipt taller than its page spills onto extra
    // pages (one per overflowing text call). So the receipt is also laid out once on a scratch
    // page, and the page is made as tall as that layout needs. Receipts whose content fits the
    // estimate keep exactly the height they always had.
    docSize = [226, Math.max(300, estimatedHeight, measureThermalHeight(data))];
    docMargin = 8;
  }

  // A4 and A5 place everything by hand and decide their own page breaks (see `ensureSpace` in the
  // generators), so PDFKit's bottom-margin auto-break is switched off for them (bottom margin 0).
  // Left on, every text call that lands below the margin silently starts a new page, and so does
  // the "Page X of N" stamp below, which doubled the page count of every multi-page invoice.
  // Thermal is one tall page and keeps the plain margin.
  const doc = new PDFDocument({
    size: docSize,
    margins: {
      top: docMargin,
      left: docMargin,
      right: docMargin,
      bottom: format === "thermal" ? docMargin : 0,
    },
    bufferPages: true,
    info: {
      Title: `Invoice ${data.invoiceNumber}`,
      Author: data.businessName,
      Subject: `Invoice for ${data.partyName}`,
      Creator: "Hisaabo",
    },
  });

  registerFonts(doc);

  if (format === "a4") {
    generateA4Invoice(doc, data);
  } else if (format === "thermal") {
    generateThermalReceipt(doc, data);
  } else {
    generateA5Invoice(doc, data);
  }

  // Add status stamp on A5 and thermal only — A4 is a formal GST document, no watermark
  if (data.status && format !== "a4") {
    const totalStampPages = doc.bufferedPageRange().count;
    for (let i = 0; i < totalStampPages; i++) {
      doc.switchToPage(i);
      renderStatusStamp(doc, data.status, doc.page.width, doc.page.height);
    }
  }

  // Add page numbers if multi-page (not on thermal receipts)
  if (format !== "thermal") {
    const totalPages = doc.bufferedPageRange().count;
    if (totalPages > 1) {
      for (let i = 0; i < totalPages; i++) {
        doc.switchToPage(i);
        const pageWidth = doc.page.width;
        const pageHeight = doc.page.height;
        doc.fontSize(7).font("NotoSans").fillColor("#9ca3af")
          .text(
            `Page ${i + 1} of ${totalPages}`,
            0, pageHeight - 20,
            { width: pageWidth, align: "center" }
          );
      }
    }
  }

  return doc;
}
