# Cross-Tenant Isolation Audit — Hisaabo API

**Date**: 2026-03-26
**Auditor**: Security Engineer Agent
**Scope**: All tRPC procedures and REST endpoints in `packages/api/src/`
**Result summary**: 2 HIGH, 3 MEDIUM findings — all fixed in this audit session
**Addendum (v0.10.1)**: tenant database naming and access, the business creator rule and the business plan-limit race; see [v0.10.1 addendum](#v0101-addendum-tenant-database-access-business-ownership-plan-limit-race)
**Addendum (2026-12)**: references stored without an ownership check, planted bank transactions, API key scope; see [2026-12 addendum](#2026-12-addendum-stored-references-and-api-key-scope)

---

## Architecture Overview

```
Request
  └── session cookie / Bearer token
        └── controlDb: sessions → users (userId, tenantId)
              └── ctx.tenantId (server-set, never client-controlled)
                    └── getTenantDb(tenantId) → ctx.db (tenant-isolated DB)
                          └── x-business-id header
                                └── hasBusinessAccess: validates business exists in ctx.db
```

The key isolation boundary is `ctx.db`: it is already scoped to the authenticated user's tenant, so no tRPC procedure can reach another tenant's data simply by querying `ctx.db`. Cross-tenant access would require supplying a foreign `tenantId` value, which is impossible because `ctx.tenantId` is derived exclusively from the server-side `sessions` table.

---

## Middleware Chain Review

| Procedure base | Auth level | Business scoping |
|---|---|---|
| `publicProcedure` | None | None |
| `protectedProcedure` | Session required | None |
| `tenantProcedure` | Session + tenant | ctx.db = tenant DB |
| `businessProcedure` | Tenant + business | ctx.businessId validated to exist in ctx.db |
| `authorizedProcedure` | Business + CASL role | Full isolation + permission checks |
| `viewerProcedure` | Alias for authorized | Same |
| `memberProcedure` | Alias for authorized | Same |
| `adminProcedure` | Alias for authorized | Same |

**Key finding**: `hasTenantAccess` does NOT re-verify that the user is a current member of the session's tenant on every request. It trusts the `tenantId` stored in the `sessions` table. This is architecturally correct — the tenant switch path (`tenant.select`) validates membership before updating the session. However, it means that removing a user from a tenant does not immediately invalidate their existing session. This is an accepted latency of up to 60 seconds (session cache TTL), not an isolation bypass.

### Cross-Business Access Within a Tenant (`hasBusinessAccess`)

`hasBusinessAccess` validates that `ctx.businessId` (from the `x-business-id` header) exists in `ctx.db`. However, it does **not** validate that the requesting user has been granted access to that specific business — only that the business exists in the tenant. In the current data model, every tenant member can access every business in the tenant. This matches the documented design: businesses are tenant-scoped resources, not user-scoped. If per-business access control is a future requirement, `hasBusinessAccess` must be extended to check a `businessMembers` table.

---

## Router-by-Router Findings

### `auth.ts` — No Issues

All procedures use `publicProcedure` or `protectedProcedure`. Email-change confirmation reads the `userId` from the server-side token record, never from client input. Magic link tokens use SHA-256 hashing and atomic mark-used updates to prevent replay.

### `tenant.ts` — No Issues

`tenant.select` verifies membership before updating the session's `tenantId`. `inviteMember`, `removeMember`, and `updateMemberRole` all re-check caller's role against the control DB on every call (no reliance on stale CASL ability).

### `business.ts`

#### `business.list` — No Issue (annotated)
Uses `tenantProcedure` with no WHERE clause. Since `ctx.db` is the tenant's isolated database, this correctly returns only the businesses belonging to the authenticated user's tenant. The lack of a WHERE clause is safe by design.

#### `business.getById` — No Issue (annotated)
Same reasoning — `ctx.db` is already tenant-scoped.

#### `business.update` — No Issue
Uses `tenantProcedure`. `ctx.db` prevents cross-tenant updates. `requireTenantAdmin` gates the mutation.

#### `business.updateSequenceNumber` — Low Risk
Uses raw `sql.identifier` for the column name, but that column is looked up from a hardcoded map (`counterColumns`), not user input. No injection risk.

### `invoice.ts`

#### FIXED — HIGH: `invoice.create` — Cross-Business `partyId` and `itemId` injection

**File**: `packages/api/src/routers/invoice.ts`, original line 177, 197-200
**Severity**: HIGH
**Attack vector**: A member of Business A passes `partyId` belonging to Business B in `invoice.create`. The invoice is created referencing Business B's party. The attacker can then query the party's ledger or stats, which would show the newly created cross-business relationship, and can manipulate Business B's party balance (especially via payment allocations).

Similarly, `itemId` values in line items were not validated. An attacker could supply item IDs from Business B, triggering stock deductions on Business B's items.

**Proof of concept**:
```
POST /api/trpc/invoice.create
x-business-id: <Business-A-ID>

{
  "partyId": "<Business-B-party-UUID>",
  "lineItems": [{ "itemId": "<Business-B-item-UUID>", "quantity": "100", ... }]
}
```

**Fix applied** (`invoice.ts`, inside transaction before insert):
```typescript
// Validate partyId belongs to this business
const [partyCheck] = await tx.select({ id: parties.id })
  .from(parties)
  .where(and(eq(parties.id, input.partyId), eq(parties.businessId, ctx.businessId)))
  .limit(1);
if (!partyCheck) throw new TRPCError({ code: "BAD_REQUEST", ... });

// Validate all itemIds belong to this business
const lineItemIds = input.lineItems.map((li) => li.itemId).filter(Boolean) as string[];
if (lineItemIds.length > 0) {
  const ownedItems = await tx.select({ id: items.id }).from(items)
    .where(and(inArray(items.id, lineItemIds), eq(items.businessId, ctx.businessId)));
  if (ownedItems.length !== new Set(lineItemIds).size)
    throw new TRPCError({ code: "BAD_REQUEST", ... });
}
```

#### FIXED — HIGH: `invoice.update` — Cross-Business `partyId` and `itemId` injection

**File**: `packages/api/src/routers/invoice.ts`, original line 320
**Severity**: HIGH
**Attack vector**: Same as `invoice.create`. A user with update access to an invoice could change its `partyId` to a party in a different business.

**Fix applied**: Same pattern — validate `partyId` and `lineItems` item IDs before applying the update.

#### `invoice.getById` — No Issue
WHERE clause includes `eq(invoices.businessId, ctx.businessId)`.

#### `invoice.list`, `invoice.updateStatus`, `invoice.delete` — No Issues
All WHERE clauses include `eq(invoices.businessId, ctx.businessId)`.

### `payment.ts`

#### FIXED — MEDIUM: `payment.create` — Unvalidated `partyId`

**File**: `packages/api/src/routers/payment.ts`, line 189
**Severity**: MEDIUM
**Attack vector**: Passing a `partyId` from a different business creates a payment record pointing to a foreign party. While the payment is correctly tagged with `businessId: ctx.businessId`, it pollutes the party's payment history and could distort ledger reports for the other business if the party is somehow queried cross-business in future features.

**Fix applied**: Added `partyId` ownership check inside the transaction before insert.

#### FIXED — MEDIUM: `payment.defaultAccount` — Missing `businessId` in final fetch

**File**: `packages/api/src/routers/payment.ts`, lines 144-155
**Severity**: MEDIUM
**Attack vector**: The `defaultAccountId` is derived from recent payments (all scoped to `ctx.businessId`), but the final `SELECT` used only `eq(bankAccounts.id, defaultAccountId)` without a `businessId` constraint. In normal operation this cannot be exploited because the ID is derived from business-scoped payments. However, defence-in-depth requires that the final fetch also checks `businessId` to prevent data leakage if the ID derivation logic ever changes.

**Fix applied**: Added `eq(bankAccounts.businessId, ctx.businessId)` to the final bank account fetch.

#### `payment.create` — Invoice allocation check — Correct
The allocation SQL includes `AND business_id = ${ctx.businessId}`:
```sql
WHERE id = ${alloc.invoiceId} AND business_id = ${ctx.businessId}
```
This prevents a user from paying (and reducing the balance of) an invoice from another business.

#### `payment.update` — Correct
Fetches the payment with `eq(payments.businessId, ctx.businessId)` before applying changes. Invoice allocation update SQL also scopes by `business_id`.

#### `payment.assignAccount` — Correct
Bank account verified with `eq(bankAccounts.businessId, ctx.businessId)`. Payment IDs in the loop are re-fetched with `eq(payments.businessId, ctx.businessId)`.

### `party.ts`

#### `party.merge` — Correct
Both `sourceId` and `targetId` are validated against `ctx.businessId` before the merge:
```typescript
.where(and(eq(parties.id, input.sourceId), eq(parties.businessId, ctx.businessId)))
.where(and(eq(parties.id, input.targetId), eq(parties.businessId, ctx.businessId)))
```

All downstream UPDATE/DELETE operations also include `eq(invoices.businessId, ctx.businessId)` and `eq(payments.businessId, ctx.businessId)`.

#### `party.ledger`, `party.ledgerReport`, `party.getById` — Correct
All verify the party belongs to `ctx.businessId` first.

### `item.ts`

#### Item variants — Correct
`updateVariant` and `deleteVariant` join `itemVariants` with `items` and check `eq(items.businessId, ctx.businessId)`. `createVariant` verifies the parent item first. `store.updateVariantStoreSettings` does the same.

#### `item.switchBaseUnit` — Correct
Stock update SQL:
```sql
WHERE item_id = ${input.id}
  AND invoice_id IN (SELECT id FROM invoices WHERE business_id = ${ctx.businessId})
```
This prevents cross-business stock manipulation.

### `store.ts` (tRPC procedures)

#### FIXED — MEDIUM: `store.getOrder` — Unscoped invoice fetch

**File**: `packages/api/src/routers/store.ts`, original lines 333-336
**Severity**: MEDIUM
**Attack vector**: The linked invoice is fetched using only `eq(invoices.id, order.invoiceId)` without a `businessId` check. Since `order.invoiceId` is set server-side when the order is created, this cannot be exploited through the current order creation flow. However, if a database inconsistency ever placed a foreign `invoiceId` in a store order, invoice data from another business would be returned.

**Fix applied**:
```typescript
const [inv] = await ctx.db.select().from(invoices)
  .where(and(
    eq(invoices.id, order.invoiceId),
    eq(invoices.businessId, ctx.businessId),   // added
  ))
  .limit(1);
```

#### `store.checkSlug`, `store.getSettings`, `store.updateSettings` — Correct
Slug uniqueness check correctly excludes the current business only. Settings fetch/update scope by `ctx.businessId`.

**Reserved slugs.** A fixed list of platform words (`RESERVED_STORE_SLUGS` in `packages/shared/src/store-slug.ts`: brand names such as `hisaabo`, auth/infra paths such as `login`, `admin`, `support`, and the storefront's own top-level paths, plus any slug that starts with `hisaabo-` or ends with `-hisaabo`) cannot be chosen, so nobody can impersonate the platform on `store.hisaabo.in/<slug>` or in OTP SMS that carry the store name. `store.updateSettings` rejects them with "This store address is reserved" both on the first choice and on a change, and `store.checkSlug` reports `{ available: false, reserved: true }`. The check runs only when the slug is actually being set or changed (inside the per-business lock, before any registry write), so a business that already holds a reserved slug is grandfathered: it keeps saving its other settings and its store keeps resolving (the public lookup never consults the list). A multi-tenant self-import cannot register a reserved slug either: it is renamed to a unique `<prefix>-<slug>` like any slug that is taken, unless the importing tenant already holds it live.

#### Order management procedures — Correct
`listOrders`, `getOrder`, `confirmOrder`, `cancelOrder`, `updateOrderStatus` all scope to `ctx.businessId`.

### `bankAccount.ts` — No Issues

All CRUD procedures, `listTransactions`, `addTransaction`, `transfer` include `eq(bankAccounts.businessId, ctx.businessId)` in WHERE clauses.

### `expense.ts` — No Issues

All procedures scope by `eq(expenses.businessId, ctx.businessId)`.

### `dashboard.ts` — No Issues

All aggregation queries include `eq(invoices.businessId, ctx.businessId)`, `eq(payments.businessId, ctx.businessId)`, etc.

### `gst.ts` — No Issues

Delegates to `generateGSTR1`/`generateGSTR3B` with explicit `ctx.businessId` parameter.

### `import.ts` — No Issues

Uses `adminProcedure`. All inserts force `businessId: ctx.businessId`. Duplicate detection uses `eq(parties.businessId, ctx.businessId)`.

### `document.ts` (factory-generated routers)

#### FIXED — HIGH: All document-type `create` procedures — Cross-Business `partyId` and `itemId`

**File**: `packages/api/src/lib/document-router-factory.ts`, original line 272 (`partyId: input.partyId` without validation)
**Severity**: HIGH
**Affected document types**: quotation, credit_note, debit_note, delivery_challan, proforma, sales_return, purchase_return
**Attack vector**: Same as `invoice.create` — supplying a foreign `partyId` or `itemId`.

**Fix applied**: Same pattern — validate `partyId` and `lineItems` item IDs at the start of the transaction in `createDocumentRouter`.

---

## REST Endpoints

### `GET /api/invoices/:id/pdf` — Correct

- Session validated against control DB
- Tenant status verified (active)
- Business validated: `WHERE businesses.id = businessId` in tenant DB (cross-tenant access prevented by `getTenantDb(tenantId)`)
- Invoice scoped: `WHERE invoices.id = invoiceId AND business_id = businessId`
- Party and line items fetched within the same tenant DB

### `GET /api/parties/:id/ledger.pdf` — Correct

Same auth pattern as invoice PDF. Party validated with `WHERE parties.id = partyId AND business_id = businessId`. Invoice and payment queries further scope by `business_id = businessId`.

### `GET /store/:slug/catalog.json` — Correct (Public endpoint, no auth)

- Slug resolved to `(tenantId, businessId)` via `resolveStoreSlug`
- Business validated: `WHERE businesses.id = resolved.businessId AND store_enabled = true`
- Items filtered: `WHERE items.business_id = resolved.businessId AND store_enabled = true`
- Sensitive fields never exposed: `purchasePrice`, raw `stockQuantity`, `hsn`, `sku` are excluded
- Query bounds: `search` is capped at 100 characters (silently truncated, never a 400, so existing storefronts keep working), `limit` is capped at 100, and the endpoint is rate limited to 120 requests/min per IP
- Description fallback (by design): the catalog publishes `COALESCE(store_description, description)` and `COALESCE(store_category, category)`. An item that is store-visible but has no store description therefore shows its internal description on the public storefront. This is intentionally unchanged (changing it would blank live stores); the web app's Manage Store Items list flags such items (the note appears only when the store and the item are both enabled), and the MCP/WebMCP `description` field docs say so. Only the `store.updateItemStoreSettings` API procedure can set a store description today; no first-party client exposes it

**Noted**: `stockQty` is included in the query result but stripped during transformation (only `inStock` boolean is returned). However a code reviewer should confirm that `stockQty` cannot leak via the `...rest` spread or serialisation.

### `POST /store/:slug/identify` — Correct (Public endpoint, no auth)

- Turnstile verification required, per-IP rate limit (20/min), Origin/Referer allow-list (see Store POST protections below)
- The phone number is validated and the store is checked to exist and be enabled, but **no customer lookup is performed**: the response is always the uniform `{ "known": false }`. It reveals neither whether a number belongs to an existing customer nor the customer's name (an earlier version returned the first name, which allowed enumeration)
- Returning-customer recognition happens only after phone verification (next entry)

### `POST /store/:slug/otp/send` and `POST /store/:slug/otp/verify` — Correct (Public endpoints, no auth)

- Only available when the business enables "verify customers by SMS code" (and, for `send`, an SMS provider is configured); otherwise 400
- `send`: Turnstile, Origin allow-list, per-IP rate limit (5/min), and at most 3 codes per phone per 15 minutes
- `verify`: Origin allow-list, per-IP rate limit (10/min), 6-digit code valid for 10 minutes with 5 attempts per code; no Turnstile on this step (the code itself is the secret and attempts are capped)
- Only after a successful verification does the response carry the signed order token (bound to business and phone, 30 minutes) and, if the phone has ordered from this business before, `known: true` with the name on that phone's most recent store order. Lookup is scoped to `business_id`

### `POST /store/:slug/order` — Correct (Public endpoint, no auth)

- Turnstile verification required, Origin/Referer allow-list (see Store POST protections below)
- Rate limited: 20 requests/min per IP and 5 orders per phone per minute
- Prices are computed server-side: the unit price comes from the database (`store_price`, else `sale_price`; per-variant and per-unit prices likewise) and totals from `calcInvoiceTotals`. The handler reads only item ids, quantities, variant/unit selection and customer details from the request; a price or total in the body is ignored
- When the business requires SMS verification, a valid order token for that phone and business is required
- Items validated: `WHERE items.business_id = resolved.businessId AND store_enabled = true`
- Variant cross-check: `variant.itemId !== oi.itemId` prevents variant-item mismatch
- All inserts force `businessId: resolved.businessId`

### Store POST protections (`identify`, `otp/send`, `otp/verify`, `order`)

The global CSRF middleware skips `/store/*`, so these routes rely on their own layers instead: Turnstile (all but `otp/verify`), the per-IP and per-phone limits above, and an Origin/Referer allow-list (`packages/api/src/lib/store-origin.ts`). The allow-list accepts `CORS_ORIGINS` plus `STORE_ALLOWED_ORIGINS` (exact origins) and any host under a parent domain listed in `STORE_ALLOWED_SUBDOMAINS_OF`; `http://localhost:*` is allowed outside production. A request with a disallowed `Origin`/`Referer` is rejected with 403 and logged. A request carrying neither header is accepted (in-app webviews strip both), so Turnstile and the rate limits remain the backstop for those. See `docs/DEPLOYMENT.md` for the variables.

---

## Cross-Reference Validation Summary

| Mutation | Input ID | Validated to caller's business? | Status |
|---|---|---|---|
| `invoice.create` | `partyId` | Yes (FIXED) | Fixed |
| `invoice.create` | `itemId[]` | Yes (FIXED) | Fixed |
| `invoice.update` | `partyId` | Yes (FIXED) | Fixed |
| `invoice.update` | `itemId[]` | Yes (FIXED) | Fixed |
| `payment.create` | `partyId` | Yes (FIXED) | Fixed |
| `payment.create` | `invoiceId` in allocations | Yes (via SQL WHERE) | Clean |
| `payment.create` | `bankAccountId` | Yes (SELECT with businessId) | Clean |
| `payment.update` | `invoiceId` in allocations | Yes (via SQL WHERE) | Clean |
| `payment.update` | `bankAccountId` | Yes (SELECT with businessId) | Clean |
| `bankAccount.transfer` | `fromAccountId`, `toAccountId` | Yes (both verified) | Clean |
| `party.merge` | `sourceId`, `targetId` | Yes | Clean |
| `item.switchBaseUnit` | `itemId` | Yes | Clean |
| `item.createVariant` | `itemId` | Yes | Clean |
| `item.updateVariant` | `variantId` | Yes (join + businessId) | Clean |
| `document.*.create` | `partyId`, `itemId[]` | Yes (FIXED) | Fixed |
| `document.convert` | `sourceDocumentId` | Yes | Clean |

---

## Tenant-Switch Attack Vector Analysis

**Question**: Can a user in Tenant A supply `x-business-id` pointing to a Business in Tenant B?

**Answer**: No. The attack is blocked at two layers:
1. `ctx.db` is set to `getTenantDb(ctx.tenantId)` in `hasTenantAccess`. This is the tenant's isolated database.
2. `hasBusinessAccess` validates `businessId` exists in `ctx.db`. Since `ctx.db` is Tenant A's database, a Business ID from Tenant B will not be found there.

**Question**: Can a user manipulate `ctx.tenantId` by forging the session cookie?

**Answer**: No. `ctx.tenantId` comes from the `sessions` table in the control DB. The session ID is a 64-character random `nanoid` string. The session can only be created server-side on login. `tenant.select` is the only mutation that updates `tenantId` in the session — and it validates membership before writing.

---

## Informational Findings

### INFO-1: Session cache does not invalidate on tenant membership removal

When a tenant admin removes a member (`tenant.removeMember`), existing sessions for that user are not invalidated. The member will retain access until:
- Their session cookie expires (30 days), OR
- The session cache entry expires (60 seconds) AND the session is actively used

**Recommendation**: Call `invalidateSessionCache` for all sessions belonging to the removed user, and optionally delete the sessions from the DB if immediate revocation is required.

### INFO-2: `business.list` returns all businesses in the tenant

`tenantProcedure` has no per-user access control — every tenant member can list and fetch all businesses. This is by design for the current role model but should be revisited if per-business access control is added.

### INFO-3: `hasTenantAccess` does not re-verify membership on every request

Membership is verified once at `tenant.select` time and stored in the session. If a user's membership is revoked, their existing sessions retain access until they expire. See INFO-1.

### INFO-4: `store/catalog.json` exposes `stockQty` in raw query

The catalog query selects `stockQty: items.stockQuantity` and the field is stripped via destructuring before the response is built. However, the `inStock` field is derived from the raw numeric value `(${items.stockQuantity})::numeric > 0`. Double-check that no serialisation path (e.g., error handler, middleware logger) could inadvertently include the raw query result before the transformation step.

### INFO-5: Rate limiting is in-memory and not distributed

The rate limit maps (`rateMap`, `orderRateMap`) are in-memory per-process. In a multi-replica deployment, rate limits are not shared across replicas. An attacker could bypass the per-IP rate limit by distributing requests across the process pool. Consider Redis-backed rate limiting for production multi-replica deployments.

---

## v0.10.1 addendum: tenant database access, business ownership, plan-limit race

Follow-up findings against the multi-tenant (`MULTI_TENANT=true`, database per tenant) deployment. The tRPC/REST findings above are unaffected.

### F-P2 (HIGH for availability): tenant database name derived from the slug could collide

`provisionTenantDatabase` named the database and role `tenant_<slug lowercased, cut to 40 chars>`. A slug is `<base up to 40-48 chars>-<nanoid(6)>`, so for a base of 34 characters or more the cut removed the random suffix: two sign-ups with the same long name (or e-mail local part) were assigned the same names and the second `CREATE DATABASE` failed, leaving that user unable to sign up. Lowercasing also reduced the entropy of what remained of the suffix.

**Fixed.** New tenants get `t_<32 random hex>` / `t_<32 random hex>_u` (34/36 chars, within the 63-byte limit), generated inside provisioning from 128 random bits and independent of the slug, which is unchanged. The names are stored in `tenants.db_name` / `db_user`; the API, `migrate.ts`, `tenant-pool.ts`, `rotate-key`, `encrypt-sensitive-fields`, the admin dashboard and `scripts/backup.sh` read them from the table or from `pg_database` and never re-derive them from a slug, so existing `tenant_<slug>` tenants are untouched. A provisioning failure still only drops the objects that call created (it cannot drop another tenant's).

### F-P3 (MEDIUM): every tenant role could connect to every tenant database

`CREATE DATABASE` grants `CONNECT` and `TEMPORARY` on the new database to `PUBLIC`, and provisioning never revoked them. Any tenant's database role (whose password the API holds, and whose credentials are the thing an SQL-injection or credential-leak in tenant-scoped code would expose) could open a session on any other tenant's database: read catalog metadata, create temporary tables, hold connections against that database's limit. Table privileges still blocked reading another tenant's rows, so this removed a defence layer rather than being a direct data leak; the database-per-tenant boundary is meant to be that layer.

**Fixed.** Provisioning now runs `GRANT CONNECT, TEMPORARY ON DATABASE ... TO <tenant role>` and `REVOKE CONNECT, TEMPORARY ON DATABASE ... FROM PUBLIC` in one statement. For databases created before 0.10.1 the migration step runs the same statement for every row of `tenants` with a database, on every start (idempotent; one connection per database server; serialised with an advisory lock; per-database failures are logged and counted, never fatal; success is verified in the catalog after each database, because a role that neither owns the database nor is a superuser gets only a Postgres WARNING and an unchanged ACL, which is counted as `failed`; `migrate.mjs --restrict-tenant-db-access` runs it alone). Roles that keep access: the tenant's own role, the database owner (the control/migration role that ran `CREATE DATABASE`) and superusers. Everything the product connects with is one of those; any other role an operator added needs an explicit `GRANT CONNECT` (see UPGRADING.md). Tests: `tenant-db-isolation.test.ts` (a tenant role is denied on another tenant's database after provisioning and after the pass, the migrator and the tenant's own role still connect, explicit grants survive).

**Not enforced by the schema, residual (L2):** nothing in the control database prevents two `tenants` rows from naming the same `(db_host, db_port, db_name)`; provisioning never does that, but a hand-edited or restored table could, and those tenants would share one physical database. 0.10.1 adds an operator preflight query (UPGRADING.md, "Before you start") that must return no rows; a unique index on `(db_host, db_port, db_name)` is planned for 0.11.0.

**Not changed, residual:** the control database and the `postgres` maintenance database keep the default `PUBLIC` connect privilege (tenant roles can connect to them but own nothing there; the control tables belong to the control role). Revisit with a dedicated control-plane role.

### Business ownership inside a database (creator rule)

A business has no tenant id. `hasBusinessAccess` / `getBusinessAccess`, the `business.*` procedures (`businessTenantScope`, now `tenantBusinessScope`), the export stream and the queue worker's job context additionally required the business creator to be a current member of the tenant, which is the only link between a business and an organisation in a **self-hosted database that holds several organisations**. The annotations above ("`business.list` ... `ctx.db` is already tenant-scoped") describe the cloud model; on a shared self-hosted database the creator rule is what scopes these procedures.

Applied unconditionally it was a defect on cloud: `tenant.removeMember` only protects owners and superadmins, so removing an admin who had created a business made that business vanish for the whole organisation, refused every request for it ("Business not found") and failed its queued jobs, although the database was already the isolation boundary.

**Fixed.** One decision, `creatorRuleApplies()` in `lib/tenant-businesses.ts`, shared by the three sites: off when `MULTI_TENANT=true`; off on self-hosted with a single `tenants` row that has never had company; **on** on self-hosted with several (until `businesses.tenant_id` exists, planned for 0.11.0), and **latched on** once several have ever existed: the first sighting writes `system_config` key `self_host_multi_org_seen`, so hard-deleting a tenant row (which leaves its businesses in the shared database) cannot flip the rule off and expose them to the surviving organisation; an operator clears the row by hand when the leftovers are gone. The state is cached 15 s (`authz.multiOrg`), invalidated on in-process tenant inserts and by the `tenants` delete trigger, and read uncached by the worker; a second organisation created by another API replica is honoured after at most the TTL. The API logs a warning at start when a self-hosted database holds more than one organisation. Tests: `business-creator-rule.test.ts` (cloud, single-org and multi-org; list/getById, the business middleware, the REST access check, the worker context; freshness of the count) and the multi-org case in `auth-cache-busting.test.ts` (creator removal still denies the very next call).

### F-P7 (LOW): plan-limit race on business creation

`enforceBusinessLimit` counted in one transaction and `business.create` inserted in another, so N concurrent creates on a plan with a limit of 1 all passed the count and all inserted. **Fixed:** the count and the insert share one transaction under `pg_advisory_xact_lock(hashtext('business-create'))` on the tenant database. Test: `business-limit-race.test.ts` (six concurrent creates on a free tenant give exactly one business; fails without the lock).

---

## 2026-12 addendum: stored references and API key scope

All findings below needed a legitimate member of one business who knew the UUID of the other business's record. Businesses are only reachable this way when they share a database (one organisation, or a self-hosted database with several), except for the API key finding. Every fix has a test in `cross-business-references.test.ts` (or the file named) that fails without it.

| Severity | Finding | Fix |
|---|---|---|
| HIGH | A recurring template could name another business's variant; running it moved that variant's stock | Items and variants checked on create, update and run; `applyStockDeltas` now requires a `businessId` |
| HIGH | A bank transaction entered by hand with `referenceType: "payment"` and another business's payment id was reversed in place of the genuine one when that payment was edited or deleted | Payment lookups scoped by business; the system reference types cannot be entered by hand |
| MEDIUM | An API key of one organisation could export, or import into, another organisation its user owns | Keys are held to their own organisation; they cannot create, join or list others |
| MEDIUM | `shipment.create` stored another business's party or invoice, and the list showed the party name and invoice number | Both checked; the joins are scoped |
| MEDIUM | `bankRecon.summary` opened any business's import; `manualMatch` accepted any record id | Scoped (`workflow-invariants.test.ts`) |
| LOW | A debit note, quotation, challan or proforma could refer to another business's invoice; GSTR-1 printed its number | Reference checked for every type; lookup scoped |
| LOW | A self-import into an empty shared database could take over a business created during the upload | Emptiness is checked again inside the transaction, under the `business-create` lock (`selfExportImport.test.ts`) |
| LOW | Foreign ids were stored (without a known leak) by expenses, categorisation rules, targets, ledger accounts, stock adjustments and document lines | Checked through `lib/ownership.ts` |

The e-way bill token cache is now keyed by business and GSTIN, so a changed GSTIN never reuses the previous one's token.

**Not changed, residual:** on a self-hosted database shared by several organisations, a person who created businesses in one and then joins another makes those businesses reachable from the second (the creator rule above). This needs `businesses.tenant_id`.

---

## Files Modified

| File | Change |
|---|---|
| `packages/api/src/routers/invoice.ts` | Added `partyId` and `itemId[]` validation in `create` and `update` |
| `packages/api/src/routers/payment.ts` | Added `partyId` validation in `create`; added `businessId` constraint to `defaultAccount` final fetch |
| `packages/api/src/routers/store.ts` | Added `businessId` constraint to linked invoice fetch in `getOrder` |
| `packages/api/src/lib/document-router-factory.ts` | Added `partyId` and `itemId[]` validation in factory-generated `create` procedure |
| `packages/api/src/routers/business.ts` | Added explanatory comments clarifying tenant-isolation guarantees |
