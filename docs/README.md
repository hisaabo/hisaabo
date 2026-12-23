# Internal Development Documents

> **Looking for product documentation?** Visit [`apps/docs/`](../apps/docs/) (the Starlight site at [docs.hisaabo.in](https://docs.hisaabo.in)) or [`apps/api-docs/`](../apps/api-docs/) (the API reference at [api-docs.hisaabo.in](https://api-docs.hisaabo.in)).

This folder contains **internal architecture documents, audit reports, and design plans** for Hisaabo contributors. These are not user-facing — they document design decisions, security posture, and implementation plans.

## Contents

### Architecture
- [`architecture/cli-mcp-design.md`](architecture/cli-mcp-design.md) — CLI tool + MCP server architecture (ADRs, package structure, tool schemas); CLI covers ~140 methods across 22 domain groups, MCP exposes 194 tools across 27 tool files (103 read-only by default; counts from `packages/mcp/src/lib/toolMeta.ts`)
- [`architecture/testing-plan.md`](architecture/testing-plan.md) — Test infrastructure design (Vitest/Jest setup, coverage strategy, CI integration)
- [`architecture/ai-features-roadmap.md`](architecture/ai-features-roadmap.md) — AI feature implementation plans (HSN auto-fill, photo-to-item, product photography)
- [`architecture/online-store.md`](architecture/online-store.md) — Online store design proposal (storefront, catalogue, order flow)
- [`architecture/role-based-ui.md`](architecture/role-based-ui.md) — Role-based UI access patterns (permission matrix, nav filtering, route guards)
- [`architecture/workflow-optimizations.md`](architecture/workflow-optimizations.md) — UX workflow optimizations identified from usability audits
- [`architecture/workflow-map.md`](architecture/workflow-map.md) — Complete workflow index (all WF-nn flows, triggers, roles, branch conditions)
- [`architecture/analytics-design.md`](architecture/analytics-design.md) — Analytics and reporting design (dashboard widgets, reports router, data model)

### Audits
- [`compliance-audit.md`](compliance-audit.md) — Indian regulatory compliance assessment (GST, DPDPA, financial accuracy)
- [`security-cross-tenant-audit.md`](security-cross-tenant-audit.md) — Multi-tenant isolation verification (every endpoint checked)
- [`usability-audit-web.md`](usability-audit-web.md) — Web app UX findings and recommendations
- [`usability-audit-mobile.md`](usability-audit-mobile.md) — Mobile app UX findings and recommendations

### Deployment
- [`DEPLOYMENT.md`](DEPLOYMENT.md) — Production deployment guide (Docker, ONCE, Cloudflare Pages)
- [`UPGRADING.md`](UPGRADING.md) — Version-to-version upgrade steps (read before pulling a new image)
- [`ROLLBACK.md`](ROLLBACK.md) — Migration rollback and downgrade procedures
- [`affected-records-report.md`](affected-records-report.md) — Read-only report of records left behind by fixed data bugs

## Feature Reference

### Reports System

A `reports` tRPC router (11 report types) accessible at the `/reports` route in the web app. All reports are scoped to the active business via `businessProcedure`.

| Report | Description |
|---|---|
| Daybook | Chronological record of all transactions |
| Sales Register | Invoice-level sales listing |
| Purchase Register | Purchase invoice listing |
| Outstanding Report | Unpaid/partially-paid receivables and payables |
| Tax Summary | GST collected and paid, period-wise |
| Cash Flow Forecast | Projected inflows/outflows from due dates |
| Collection Efficiency + DSO | Payment collection rate and Days Sales Outstanding |
| Item-wise Sales | Revenue and quantity breakdown per item |
| Stock Summary | Current stock levels per item |
| Party Statement | Ledger-style transaction history per party |
| Payment Summary | Payments grouped by mode and period |

### Dashboard Analytics Widgets

Four new widgets added to the main dashboard:

- **Payment Mode Breakdown** — Donut chart showing split across cash, UPI, bank transfer, etc.
- **Collection Efficiency Card** — KPI showing collection rate with comparison to previous period.
- **Expense Category Breakdown** — Horizontal bar chart grouping expenses by category.
- **Monthly Comparison** — Side-by-side current vs. previous month for revenue and expenses.

### Sales Targets

Seller performance tracking, managed under Settings → Sales Targets (admin only).

- **Target types**: `order_count`, `order_value`, `item_quantity`
- **Periods**: `daily`, `weekly`, `monthly`, `quarterly`, `custom`
- Dashboard widget shows each seller's progress toward their active target.

### Bank Accounts

A `bankAccount` tRPC router with 9 endpoints, all scoped to the active business via `businessProcedure`.

| Endpoint | Description |
|---|---|
| `list` | All bank accounts for the business |
| `getById` | Single account with balance |
| `create` | Add a new bank/cash account |
| `update` | Edit account name or details |
| `delete` | Remove an account (fails if transactions exist) |
| `listTransactions` | Paginated ledger for a single account |
| `addTransaction` | Record a manual debit or credit |
| `transfer` | Transfer between two accounts (creates paired entries) |
| `summary` | Aggregate balance and transaction counts across all accounts |

### Document Types

Seven additional invoice-like document types, each with its own tRPC router generated by `document-router-factory.ts` (list, getById, create, update, delete, convert).

| Type | Router key | Use case |
|---|---|---|
| Quotation | `quotation` | Price estimate before a sale |
| Proforma Invoice | `proforma` | Advance billing / import/export formality |
| Delivery Challan | `deliveryChallan` | Goods dispatch note; converts to invoice with `skipStockAdjustment: true` |
| Credit Note | `creditNote` | Reduce a customer's outstanding balance (sales return value) |
| Debit Note | `debitNote` | Increase a vendor's outstanding balance (purchase return value) |
| Sales Return | `salesReturn` | Record returned goods from a customer |
| Purchase Return | `purchaseReturn` | Record goods returned to a vendor |

The shared `document.convert` mutation handles converting any document type to a final tax invoice.

### Shipments

**Configuring shipping** — Settings → Shipping has three sections:

- **Built-in delivery methods**: `self_pickup` (default), `hand_delivery`, `bus`, `transport`, `courier`, `post`. Always available, cannot be removed.
- **Custom delivery methods**: Businesses can add their own channels (e.g. "Dunzo", "Porter", "Local Tempo") with a name and a "has tracking" toggle. Stored in `businesses.customShippingMethods` (JSONB).
- **Carrier API integration**: 7 Indian carriers pre-configured — Delhivery, BlueDart, DTDC, Ecom Express, India Post, Shadowfax, Xpressbees. Each carrier card accepts an API key and account ID, has an enable toggle, and displays a per-business webhook URL (`POST /webhooks/shipping/:businessId`). Credentials are stored in `businesses.carrierCredentials` (JSONB). Status updates pushed to that webhook are recorded in the `shipmentEvents` table.

A `shipment` tRPC router with 5 endpoints, all scoped to the active business via `businessProcedure`.

**Table and relationships**

The `shipments` table has a nullable `invoiceId` (FK → `invoices.id`) and a nullable `partyId` (FK → `parties.id`). A shipment can be attached to an invoice, a party, both, or neither (standalone). The `list` and `getById` queries join both tables to return `invoiceNumber` and `partyName` alongside the shipment row.

**Auto-creation from invoice charges**

A shipment row is auto-created at the end of `invoice.create` **only when a shipping/freight charge is present** on a sale invoice. The charge label must match the regex `/shipping|delivery|freight|transport/i` (e.g. "Shipping Charges", "Freight", "Delivery Charges", "Transport Fee") — its `amount` is written verbatim to `shipments.cost`. Sale invoices with no matching charge and all purchase invoices do not trigger auto-creation.

Invoices where `deliveryMethod` is `"self_pickup"` never create a shipment record regardless of charges.

**Known carrier tracking URL auto-generation**

When a shipment is created or updated with a recognised `carrier` value and a `trackingNumber`, the router auto-generates `trackingUrl` using these templates:

| Carrier key | Example URL |
|---|---|
| `delhivery` | `https://www.delhivery.com/track/package/{awb}` |
| `bluedart` | `https://www.bluedart.com/tracking/{awb}` |
| `dtdc` | `https://www.dtdc.in/tracking/shipment-tracking.asp?strCnno={awb}` |
| `ecom_express` | `https://ecomexpress.in/tracking/?awb_field={awb}` |
| `india_post` | `https://www.indiapost.gov.in/_layouts/15/DOP.Portal.Tracking/TrackConsignment.aspx?ConsignmentNumber={awb}` |
| `shadowfax` | `https://tracker.shadowfax.in/#/track/{awb}` |
| `xpressbees` | `https://www.xpressbees.com/shipment/tracking?awbNo={awb}` |

The carrier key is derived from the stored string by lowercasing and replacing spaces/hyphens with underscores (e.g. "Ecom Express" → `ecom_express`). Unknown carriers produce no auto-URL; a manual `trackingUrl` can be supplied instead.

**Status lifecycle**

`pending` → `shipped` → `in_transit` → `delivered` → `returned`

When `status` is updated to `"delivered"` and no explicit `actualDelivery` timestamp is provided, the server sets `actualDelivery` to the current time automatically.

### Recurring Invoices

Automated invoice generation from recurring templates. Templates define a party, line items (JSONB), frequency, and optional end date/max runs. An in-process scheduler (60s tick in `server.ts`) generates invoices for due templates.

**Schema**: `recurring_invoice_templates` (template config) + `recurring_invoice_runs` (execution history).

**Router**: `recurringInvoice` — 12 endpoints:

| Endpoint | Description |
|---|---|
| `list` | Paginated templates, filterable by status |
| `getById` | Full template details including line items |
| `create` | New recurring template |
| `update` | Modify template config |
| `delete` | Remove template and all runs |
| `pause` | Pause an active template |
| `resume` | Resume a paused template (recalculates next run date) |
| `runNow` | Manually trigger invoice generation |
| `executionHistory` | Paginated run log for a template |
| `planUsage` | Monthly run count + template count |
| `suggestions` | AI-detected recurring patterns (parties with 3+ invoices at regular intervals, CV < 0.5) |

**Frequencies**: weekly, biweekly, monthly, quarterly, half_yearly, yearly, custom (N days).

**Plan limits**: Free plan allows 5 successful runs/month/business. Exceeded runs are recorded as `skipped_limit`.

**Inactive organizations** (`MULTI_TENANT=true` only; `lib/tenant-inactivity-policy.ts`): after 7 days without a signed-in request, an organization's recurring invoices, collection reminders and idempotency sweep pause, and the notification dispatcher visits it hourly instead of on every full sweep. API key calls do not count as activity. When someone returns, recurring invoices that came due during the pause are recorded as `skipped_inactive` and the template continues with its next date. Verified owners get an email after 30 idle days, then weekly, three at most (needs `RESEND_API_KEY`); anyone signing in resets the count. Self-hosted installs are exempt.

**Suggestions engine**: Analyzes last 2 months of invoices, detects median interval + coefficient of variation for top 20 parties. Returns suggested frequency, median amount, and invoice count.

### Import

A `import` tRPC router powering the MyBillBook import wizard (`ImportWizard.tsx`). All four endpoints operate under `businessProcedure` and accept CSV/JSON payloads parsed client-side.

| Endpoint | Description |
|---|---|
| `importParties` | Bulk-create customers and vendors |
| `importItems` | Bulk-create inventory items (`normalizeUnit()` maps 45+ unit codes) |
| `importInvoices` | Bulk-create sale and purchase invoices |
| `importPayments` | Bulk-create payment records linked to imported invoices |

Unmapped unit codes are collected and returned in the response so no data is silently dropped.

### Item Import

`normalizeUnit()` maps 45+ MyBillBook unit codes to Hisaabo's internal unit enum. Unmapped codes are tracked and surfaced to the importer so no data is silently dropped.

### Web App

- Multi-business switching via a sidebar popover — clicking the business name opens a popover listing all businesses and a "Create New Business" option. Selecting a business reloads all data for that context and invalidates cached queries (`BusinessSwitcher.tsx`).

### Invoice Improvements

- Unit label is shown alongside quantity in both the web UI and generated PDFs.
- Overdue status is computed dynamically at query time — no stored flag to go stale.
- `skipStockAdjustment` flag on invoice creation for challan-to-invoice conversion (avoids double stock deduction).
- Party pre-fill when creating a repeat invoice from a party's record (OPT-01).
- Select All / Clear All controls in the payment panel (OPT-02).
- Payment button is conditionally shown based on invoice status (OPT-06).
- **Clickable UPI QR codes** in invoice and ledger PDFs — clicking the QR code opens the UPI payment app with the amount pre-filled. Uses the remaining balance for partially paid invoices and the closing balance for ledger reports. Built on the `upi://pay` deep link scheme.

### Mobile App

- Multi-business switching via a bottom sheet on the home dashboard — tap the business name to see all businesses and a "Create New Business" option. Switching invalidates cached data and reloads for the selected business (`BusinessSwitcherSheet.tsx`, `BusinessSwitcherContext`).
- Variant and alt-unit selection in the mobile invoice creation flow (G-08).
- Inline party creation directly from the invoice screen (OPT-03).
- Due date auto-populated from the selected party's credit terms (OPT-04).
- Biometric authentication failure falls back to PIN entry automatically.
- `AuthGateRouter` introduced to fix lock screen navigation edge cases.

## For contributors

These docs help you understand **why** things are built the way they are. Before making significant changes to any area, check if there's an architecture doc covering it — it'll save you time and help your PR get reviewed faster.
