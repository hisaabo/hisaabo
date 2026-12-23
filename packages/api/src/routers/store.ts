import { eq, and, ilike, sql, desc, gte, lte, inArray, or, isNull } from "drizzle-orm";
import { z } from "zod";
import { businesses, items, itemVariants, storeOrders, invoices, invoiceItems } from "@hisaabo/db";
import { paginationSchema, isReservedStoreSlug, checkStoreSlugReserved } from "@hisaabo/shared";
import { router, viewerProcedure, memberProcedure, adminProcedure, type TenantDatabase } from "../trpc.js";
import { TRPCError } from "@trpc/server";
import { requireCan } from "../lib/permissions.js";
import { escapeLike } from "../lib/escape-like.js";
import { isSmsConfigured } from "../lib/sms.js";
import { assertNoPaymentsOrActiveIrn } from "../lib/invoice-unlink-guard.js";
import { applyStockDeltas } from "../lib/stock-adjust.js";
import { cacheBus } from "../lib/cache/bus.js";
import {
  isRegistryEnabled,
  checkAvailability,
  applyStoreChange,
  SlugConflictError,
  isUniqueViolation,
} from "../lib/store-slug-registry.js";
import { logger } from "../lib/logger.js";

const SLUG_TAKEN_MESSAGE = "This store URL is already taken. Please choose a different one.";
const SLUG_SET_ONCE_MESSAGE = "Your store link can only be set once.";

type Tx = Parameters<Parameters<TenantDatabase["transaction"]>[0]>[0];
type OrderInvoice = typeof invoices.$inferSelect;

/** The order's linked invoice, locked (after the order row), or undefined when it has none. */
async function lockOrderInvoice(
  tx: Tx,
  order: { invoiceId: string | null; businessId: string },
): Promise<OrderInvoice | undefined> {
  if (!order.invoiceId) return undefined;
  const [invoice] = await tx.select().from(invoices)
    .where(and(eq(invoices.id, order.invoiceId), eq(invoices.businessId, order.businessId)))
    .for("update");
  return invoice;
}

function isLive(invoice: OrderInvoice | undefined): invoice is OrderInvoice {
  return !!invoice && !invoice.deletedAt && invoice.status !== "cancelled";
}

/**
 * Set-once rule for the public store slug. Must be evaluated on the current
 * row while holding the per-business lock (multi-tenant: advisory lock in
 * applyStoreChange; self-hosted: SELECT ... FOR UPDATE), so two concurrent
 * requests cannot both spend the single allowed change.
 *  - no slug yet: first choice allowed
 *  - same slug / slug omitted: no-op, allowed
 *  - different slug (or clearing it): allowed only while store_slug_auto_assigned
 *  - a slug on the reserved list (shared RESERVED_STORE_SLUGS) can be neither
 *    first chosen nor changed to. This runs only once the slug is known to be
 *    changing, so a business that already holds a reserved slug (grandfathered)
 *    keeps saving its other settings: the same-slug no-op above returns first.
 * Returns whether the slug is changing (the caller then clears the flag).
 */
function assertSlugChangeAllowed(
  cur: { storeSlug: string | null; storeSlugAutoAssigned: boolean },
  requested: string | null | undefined,
): { changing: boolean } {
  if (requested === undefined) return { changing: false };
  const next = requested || null;
  if (next === cur.storeSlug) return { changing: false };
  if (cur.storeSlug && !cur.storeSlugAutoAssigned) {
    throw new TRPCError({ code: "FORBIDDEN", message: SLUG_SET_ONCE_MESSAGE });
  }
  const reserved = checkStoreSlugReserved(next, cur.storeSlug);
  if (reserved) throw new TRPCError({ code: "BAD_REQUEST", message: reserved });
  return { changing: true };
}

// ── Validators ─────────────────────────────────────────────────

const updateStoreSettingsSchema = z.object({
  storeEnabled: z.boolean().optional(),
  storeSlug: z.string()
    .min(3)
    .max(50)
    .regex(/^[a-z0-9][a-z0-9-]*[a-z0-9]$/, "Slug must be lowercase alphanumeric with hyphens")
    .optional()
    .nullable(),
  storeTagline: z.string().max(200).optional().nullable(),
  storeAccentColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional().nullable(),
  storeMinOrderAmount: z.string().regex(/^\d+(\.\d{1,2})?$/).optional().nullable(),
  storeDeliveryNote: z.string().max(500).optional().nullable(),
  storeWhatsappNumber: z.string().max(15).optional().nullable(),
  storeAllowNegativeStock: z.boolean().optional(),
  storeRequirePhoneOtp: z.boolean().optional(),
  storeOrderPrefix: z.string().min(1).max(10).optional(),
});

const storeOrderStatuses = ["pending", "confirmed", "preparing", "ready", "delivered", "cancelled"] as const;

// ── Router ─────────────────────────────────────────────────────

export const storeRouter = router({

  // ── Store Settings ───────────────────────────────────────────

  checkSlug: viewerProcedure
    .input(z.object({ slug: z.string().min(3).max(50) }))
    .query(async ({ input, ctx }): Promise<{ available: boolean; reserved?: boolean }> => {
      requireCan(ctx.ability, "read", "Store");
      // Reserved platform words are never available, except to the business
      // that already holds one (grandfathered), which stays "available" below.
      if (isReservedStoreSlug(input.slug)) {
        const [own] = await ctx.db.select({ storeSlug: businesses.storeSlug })
          .from(businesses)
          .where(eq(businesses.id, ctx.businessId))
          .limit(1);
        if (checkStoreSlugReserved(input.slug, own?.storeSlug)) return { available: false, reserved: true };
      }
      const [existing] = await ctx.db.select({ id: businesses.id })
        .from(businesses)
        .where(and(
          eq(businesses.storeSlug, input.slug),
          sql`${businesses.id} != ${ctx.businessId}`,
        ))
        .limit(1);
      if (existing) return { available: false };
      // Multi-tenant: slugs are globally unique across tenants — ask the
      // registry (tenant/business come from the authenticated context).
      if (isRegistryEnabled()) {
        return { available: await checkAvailability(input.slug, ctx.tenantId, ctx.businessId) };
      }
      return { available: true };
    }),

  getSettings: viewerProcedure.query(async ({ ctx }) => {
    requireCan(ctx.ability, "read", "Store");
    const [biz] = await ctx.db.select({
      storeEnabled: businesses.storeEnabled,
      storeSlug: businesses.storeSlug,
      storeSlugAutoAssigned: businesses.storeSlugAutoAssigned,
      storeTagline: businesses.storeTagline,
      storeAccentColor: businesses.storeAccentColor,
      storeMinOrderAmount: businesses.storeMinOrderAmount,
      storeDeliveryNote: businesses.storeDeliveryNote,
      storeWhatsappNumber: businesses.storeWhatsappNumber,
      storeAllowNegativeStock: businesses.storeAllowNegativeStock,
      storeRequirePhoneOtp: businesses.storeRequirePhoneOtp,
      storeOrderPrefix: businesses.storeOrderPrefix,
      nextStoreOrderNumber: businesses.nextStoreOrderNumber,
      currency: businesses.currency,
    }).from(businesses)
      .where(eq(businesses.id, ctx.businessId))
      .limit(1);

    if (!biz) throw new TRPCError({ code: "NOT_FOUND", message: "Business not found" });
    return { ...biz, phoneOtpAvailable: isSmsConfigured() };
  }),

  updateSettings: adminProcedure
    .input(updateStoreSettingsSchema)
    .mutation(async ({ input, ctx }) => {
      requireCan(ctx.ability, "manage", "Store");

      if (input.storeRequirePhoneOtp && !isSmsConfigured()) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Phone verification needs an SMS provider. Ask the server administrator to configure SMS_PROVIDER.",
        });
      }

      // Validate slug uniqueness within this tenant's businesses
      if (input.storeSlug) {
        const [existing] = await ctx.db.select({ id: businesses.id })
          .from(businesses)
          .where(and(
            eq(businesses.storeSlug, input.storeSlug),
            // Exclude current business
            sql`${businesses.id} != ${ctx.businessId}`,
          ))
          .limit(1);

        if (existing) {
          throw new TRPCError({
            code: "CONFLICT",
            message: SLUG_TAKEN_MESSAGE,
          });
        }
      }

      type Db = typeof ctx.db;
      // `clearAutoAssigned`: the slug is changing, so the one allowed change is spent.
      const runUpdate = async (db: Db, clearAutoAssigned: boolean) => {
        const [row] = await db.update(businesses)
          .set({
            ...input,
            ...(clearAutoAssigned ? { storeSlugAutoAssigned: false } : {}),
            updatedAt: new Date(),
          })
          .where(eq(businesses.id, ctx.businessId))
          .returning({
            storeEnabled: businesses.storeEnabled,
            storeSlug: businesses.storeSlug,
            storeSlugAutoAssigned: businesses.storeSlugAutoAssigned,
            storeTagline: businesses.storeTagline,
            storeAccentColor: businesses.storeAccentColor,
            storeMinOrderAmount: businesses.storeMinOrderAmount,
            storeDeliveryNote: businesses.storeDeliveryNote,
            storeWhatsappNumber: businesses.storeWhatsappNumber,
            storeAllowNegativeStock: businesses.storeAllowNegativeStock,
            storeRequirePhoneOtp: businesses.storeRequirePhoneOtp,
            storeOrderPrefix: businesses.storeOrderPrefix,
          });
        return row;
      };

      const touchesStore = input.storeSlug !== undefined || input.storeEnabled !== undefined;
      if (!isRegistryEnabled() || !touchesStore) {
        try {
          // Row lock: serialises concurrent slug changes on this business.
          return await ctx.db.transaction(async (tx) => {
            const [cur] = await tx.select({
              storeSlug: businesses.storeSlug,
              storeSlugAutoAssigned: businesses.storeSlugAutoAssigned,
            }).from(businesses).where(eq(businesses.id, ctx.businessId)).limit(1).for("update");
            if (!cur) throw new TRPCError({ code: "NOT_FOUND", message: "Business not found" });
            const { changing } = assertSlugChangeAllowed(cur, input.storeSlug);
            return await runUpdate(tx as unknown as Db, changing);
          });
        } finally {
          // Self-hosted: drop cached slug resolutions (old slug unknown here).
          if (touchesStore) cacheBus.invalidate({ kind: "storeSlug" });
        }
      }

      // Multi-tenant: one control transaction around the tenant write. The
      // set-once check runs in `prepare`, under the per-business advisory
      // lock and before any registry or tenant write.
      let cur: { storeSlug: string | null; storeEnabled: boolean; storeSlugAutoAssigned: boolean } | undefined;
      let changing = false;

      try {
        return await applyStoreChange({
          tenantId: ctx.tenantId,
          businessId: ctx.businessId,
          oldSlug: null,
          newSlug: null,
          newEnabled: false,
          prepare: async () => {
            const [row] = await ctx.db.select({
              storeSlug: businesses.storeSlug,
              storeEnabled: businesses.storeEnabled,
              storeSlugAutoAssigned: businesses.storeSlugAutoAssigned,
            }).from(businesses).where(eq(businesses.id, ctx.businessId)).limit(1);
            if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Business not found" });
            cur = row;
            ({ changing } = assertSlugChangeAllowed(row, input.storeSlug));
            return {
              oldSlug: row.storeSlug,
              newSlug: input.storeSlug === undefined ? row.storeSlug : input.storeSlug,
              newEnabled: input.storeEnabled ?? row.storeEnabled,
            };
          },
          runTenantUpdate: () => runUpdate(ctx.db, changing),
          revertTenant: async () => {
            if (!cur) return;
            await ctx.db.update(businesses)
              .set({
                storeSlug: cur.storeSlug, storeEnabled: cur.storeEnabled,
                storeSlugAutoAssigned: cur.storeSlugAutoAssigned, updatedAt: new Date(),
              })
              .where(eq(businesses.id, ctx.businessId));
          },
        });
      } catch (err) {
        if (err instanceof TRPCError) throw err;
        if (err instanceof SlugConflictError || isUniqueViolation(err)) {
          throw new TRPCError({ code: "CONFLICT", message: SLUG_TAKEN_MESSAGE });
        }
        logger.error({ err, tenantId: ctx.tenantId, businessId: ctx.businessId }, "store.updateSettings failed");
        throw err;
      }
    }),

  // ── Item Visibility ──────────────────────────────────────────

  listStoreItems: viewerProcedure
    .input(z.object({
      search: z.string().nullish(),
      category: z.string().nullish(),
      storeEnabled: z.boolean().nullish(),
      /**
       * Items already on the store first, then the rest, each group in the usual
       * order (storeSortOrder, name, id). Sorted here, not in the client, because
       * the list is paged: selected items past the first page must still come first.
       * Reflects what is SAVED, so a manager's unsaved ticks never reorder the list.
       */
      selectedFirst: z.boolean().nullish(),
      ...paginationSchema.shape,
    }))
    .query(async ({ input, ctx }) => {
      requireCan(ctx.ability, "read", "Store");
      // Active store-admin catalog — soft-deleted items should not show
      // up in the "manage store visibility" view.
      const conditions = [eq(items.businessId, ctx.businessId), isNull(items.deletedAt)];

      if (input.search) {
        conditions.push(ilike(items.name, `%${escapeLike(input.search)}%`));
      }
      if (input.category) {
        conditions.push(eq(items.category, input.category));
      }
      if (input.storeEnabled !== null && input.storeEnabled !== undefined) {
        conditions.push(eq(items.storeEnabled, input.storeEnabled));
      }

      const offset = (input.page - 1) * input.limit;

      const [data, [{ count }]] = await Promise.all([
        ctx.db.select({
          id: items.id,
          name: items.name,
          description: items.description,
          unit: items.unit,
          salePrice: items.salePrice,
          category: items.category,
          taxPercent: items.taxPercent,
          taxInclusive: items.taxInclusive,
          stockQuantity: items.stockQuantity,
          itemType: items.itemType,
          itemMode: items.itemMode,
          // Store-specific fields
          storeEnabled: items.storeEnabled,
          storePrice: items.storePrice,
          storeSortOrder: items.storeSortOrder,
          storeCategory: items.storeCategory,
          storeDescription: items.storeDescription,
        }).from(items)
          .where(and(...conditions))
          .orderBy(
            ...(input.selectedFirst ? [desc(items.storeEnabled)] : []),
            items.storeSortOrder, items.name, items.id,
          )
          .limit(input.limit)
          .offset(offset),
        ctx.db.select({ count: sql<number>`count(*)::int` }).from(items)
          .where(and(...conditions)),
      ]);

      return { data, total: count, page: input.page, limit: input.limit };
    }),

  bulkToggleItems: memberProcedure
    .input(z.object({
      itemIds: z.array(z.string().uuid()).min(1).max(500),
      storeEnabled: z.boolean(),
    }))
    .mutation(async ({ input, ctx }) => {
      requireCan(ctx.ability, "update", "Store");
      // Active mutation — skip soft-deleted items in the bulk toggle.
      // A toggle on a deleted row is nonsense (it's not visible anywhere).
      await ctx.db.update(items)
        .set({ storeEnabled: input.storeEnabled, updatedAt: new Date() })
        .where(and(
          inArray(items.id, input.itemIds),
          eq(items.businessId, ctx.businessId),
          isNull(items.deletedAt),
        ));
      return { updated: input.itemIds.length };
    }),

  updateItemStoreSettings: memberProcedure
    .input(z.object({
      itemId: z.string().uuid(),
      storePrice: z.string().regex(/^\d+(\.\d{1,2})?$/).nullish(),
      storeSortOrder: z.number().int().min(0).nullish(),
      storeCategory: z.string().max(100).nullish(),
      storeDescription: z.string().max(1000).nullish(),
    }))
    .mutation(async ({ input, ctx }) => {
      requireCan(ctx.ability, "update", "Store");

      const { itemId, ...fields } = input;

      // Build update object — nullish values explicitly set to null (clearing)
      const updateData: Record<string, unknown> = { updatedAt: new Date() };
      if (fields.storePrice !== undefined) updateData.storePrice = fields.storePrice;
      if (fields.storeSortOrder !== undefined) updateData.storeSortOrder = fields.storeSortOrder ?? 0;
      if (fields.storeCategory !== undefined) updateData.storeCategory = fields.storeCategory;
      if (fields.storeDescription !== undefined) updateData.storeDescription = fields.storeDescription;

      // Active mutation — soft-deleted items cannot be re-configured.
      const [updated] = await ctx.db.update(items)
        .set(updateData)
        .where(and(
          eq(items.id, itemId),
          eq(items.businessId, ctx.businessId),
          isNull(items.deletedAt),
        ))
        .returning({
          id: items.id,
          storeEnabled: items.storeEnabled,
          storePrice: items.storePrice,
          storeSortOrder: items.storeSortOrder,
          storeCategory: items.storeCategory,
          storeDescription: items.storeDescription,
        });

      if (!updated) throw new TRPCError({ code: "NOT_FOUND", message: "Item not found" });
      return updated;
    }),

  updateVariantStoreSettings: memberProcedure
    .input(z.object({
      variantId: z.string().uuid(),
      storeEnabled: z.boolean().optional(),
      storePrice: z.string().regex(/^\d+(\.\d{1,2})?$/).nullish(),
    }))
    .mutation(async ({ input, ctx }) => {
      requireCan(ctx.ability, "update", "Store");

      // Active mutation — both the parent item and the variant must be
      // non-deleted before the store settings can be changed.
      const [existing] = await ctx.db.select({
        variantId: itemVariants.id,
        businessId: items.businessId,
      }).from(itemVariants)
        .innerJoin(items, eq(items.id, itemVariants.itemId))
        .where(and(
          eq(itemVariants.id, input.variantId),
          eq(items.businessId, ctx.businessId),
          isNull(items.deletedAt),
          isNull(itemVariants.deletedAt),
        ))
        .limit(1);

      if (!existing) throw new TRPCError({ code: "NOT_FOUND", message: "Variant not found" });

      const updates: Record<string, unknown> = { updatedAt: new Date() };
      if (input.storeEnabled !== undefined) updates.storeEnabled = input.storeEnabled;
      if (input.storePrice !== undefined) updates.storePrice = input.storePrice;

      const [updated] = await ctx.db.update(itemVariants)
        .set(updates)
        .where(and(eq(itemVariants.id, input.variantId), isNull(itemVariants.deletedAt)))
        .returning();

      return updated;
    }),

  // ── Orders ───────────────────────────────────────────────────

  listOrders: viewerProcedure
    .input(z.object({
      status: z.enum(storeOrderStatuses).nullish(),
      fromDate: z.string().datetime().nullish(),
      toDate: z.string().datetime().nullish(),
      search: z.string().nullish(), // search by name, phone, order number
      ...paginationSchema.shape,
    }))
    .query(async ({ input, ctx }) => {
      requireCan(ctx.ability, "read", "Store");
      const conditions = [eq(storeOrders.businessId, ctx.businessId)];

      if (input.status) conditions.push(eq(storeOrders.status, input.status));
      if (input.fromDate) conditions.push(gte(storeOrders.createdAt, new Date(input.fromDate)));
      if (input.toDate) conditions.push(lte(storeOrders.createdAt, new Date(input.toDate)));
      if (input.search) {
        const term = `%${escapeLike(input.search)}%`;
        conditions.push(or(
          ilike(storeOrders.customerName, term),
          ilike(storeOrders.customerPhone, term),
          ilike(storeOrders.orderNumber, term),
        )!);
      }

      const offset = (input.page - 1) * input.limit;

      const [data, [{ count }]] = await Promise.all([
        ctx.db.select({
          id: storeOrders.id,
          orderNumber: storeOrders.orderNumber,
          status: storeOrders.status,
          customerName: storeOrders.customerName,
          customerPhone: storeOrders.customerPhone,
          customerEmail: storeOrders.customerEmail,
          deliveryAddress: storeOrders.deliveryAddress,
          deliveryCity: storeOrders.deliveryCity,
          deliveryPincode: storeOrders.deliveryPincode,
          totalAmount: storeOrders.totalAmount,
          itemCount: storeOrders.itemCount,
          invoiceId: storeOrders.invoiceId,
          createdAt: storeOrders.createdAt,
          confirmedAt: storeOrders.confirmedAt,
        }).from(storeOrders)
          .where(and(...conditions))
          .orderBy(desc(storeOrders.createdAt), desc(storeOrders.id))
          .limit(input.limit)
          .offset(offset),
        ctx.db.select({ count: sql<number>`count(*)::int` }).from(storeOrders)
          .where(and(...conditions)),
      ]);

      return { data, total: count, page: input.page, limit: input.limit };
    }),

  getOrder: viewerProcedure
    .input(z.object({ id: z.string().uuid() }))
    .query(async ({ input, ctx }) => {
      requireCan(ctx.ability, "read", "Store");

      const [order] = await ctx.db.select().from(storeOrders)
        .where(and(
          eq(storeOrders.id, input.id),
          eq(storeOrders.businessId, ctx.businessId),
        ))
        .limit(1);

      if (!order) throw new TRPCError({ code: "NOT_FOUND", message: "Order not found" });

      // Fetch linked invoice + line items if available
      // Security: always scope invoice lookup to the current business to prevent
      // leaking invoices from other businesses via a cross-reference in invoiceId.
      let invoice = null;
      let lineItems: typeof invoiceItems.$inferSelect[] = [];
      if (order.invoiceId) {
        const [inv] = await ctx.db.select().from(invoices)
          .where(and(
            eq(invoices.id, order.invoiceId),
            eq(invoices.businessId, ctx.businessId),
          ))
          .limit(1);
        invoice = inv ?? null;

        if (invoice) {
          lineItems = await ctx.db.select().from(invoiceItems)
            .where(eq(invoiceItems.invoiceId, order.invoiceId))
            .orderBy(invoiceItems.sortOrder);
        }
      }

      return { ...order, invoice, lineItems };
    }),

  confirmOrder: memberProcedure
    .input(z.object({ orderId: z.string().uuid() }))
    .mutation(async ({ input, ctx }) => {
      requireCan(ctx.ability, "update", "Store");

      return ctx.db.transaction(async (tx) => {
        const [order] = await tx.select().from(storeOrders)
          .where(and(
            eq(storeOrders.id, input.orderId),
            eq(storeOrders.businessId, ctx.businessId),
          ))
          .limit(1)
          .for("update");

        if (!order) throw new TRPCError({ code: "NOT_FOUND", message: "Order not found" });
        if (order.status !== "pending") {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: `Cannot confirm an order with status "${order.status}"`,
          });
        }

        const invoice = await lockOrderInvoice(tx, order);
        if (order.invoiceId && !isLive(invoice)) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "The invoice of this order was cancelled and its stock returned. Cancel the order instead.",
          });
        }

        // Update order status
        await tx.update(storeOrders)
          .set({
            status: "confirmed",
            confirmedAt: new Date(),
            updatedAt: new Date(),
          })
          .where(eq(storeOrders.id, input.orderId));

        // Update linked invoice from draft → sent. One that has moved on (a payment made it
        // partial or paid) keeps its status.
        if (invoice && (invoice.status === "draft" || invoice.status === "unfulfilled")) {
          await tx.update(invoices)
            .set({ status: "sent", updatedAt: new Date() })
            .where(eq(invoices.id, invoice.id));
        }

        return { success: true, orderId: input.orderId };
      });
    }),

  cancelOrder: memberProcedure
    .input(z.object({
      orderId: z.string().uuid(),
      reason: z.string().max(500).optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      requireCan(ctx.ability, "update", "Store");

      return ctx.db.transaction(async (tx) => {
        const [order] = await tx.select().from(storeOrders)
          .where(and(
            eq(storeOrders.id, input.orderId),
            eq(storeOrders.businessId, ctx.businessId),
          ))
          .limit(1)
          .for("update");

        if (!order) throw new TRPCError({ code: "NOT_FOUND", message: "Order not found" });
        if (order.status === "delivered" || order.status === "cancelled") {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: `Cannot cancel an order with status "${order.status}"`,
          });
        }

        // An invoice with payments or a live IRN cannot be cancelled here either. One that was
        // already cancelled or deleted has given its stock back: only the order is left to close.
        const invoice = await lockOrderInvoice(tx, order);
        const cancelInvoice = isLive(invoice);
        if (cancelInvoice) await assertNoPaymentsOrActiveIrn(tx, "cancel", invoice);

        // Update order status
        await tx.update(storeOrders)
          .set({
            status: "cancelled",
            cancellationReason: input.reason ?? null,
            cancelledAt: new Date(),
            updatedAt: new Date(),
          })
          .where(eq(storeOrders.id, input.orderId));

        // Cancel linked invoice
        if (cancelInvoice) {
          await tx.update(invoices)
            .set({ status: "cancelled", updatedAt: new Date() })
            .where(eq(invoices.id, invoice.id));

          // Put back the stock the order decremented at placement. Mirrors the
          // decrement in POST /store/:slug/order (server.ts): variant lines
          // restore the variant's stock, others restore quantity * conversion
          // factor on the item. The invoice is locked and still live, so this
          // runs at most once per invoice.
          const lines = await tx.select({
            itemId: invoiceItems.itemId,
            variantId: invoiceItems.variantId,
            quantity: invoiceItems.quantity,
            conversionFactor: invoiceItems.conversionFactor,
          }).from(invoiceItems).where(eq(invoiceItems.invoiceId, invoice.id));

          await applyStockDeltas(tx, lines.map((li) => ({ ...li, sign: 1 })), { businessId: ctx.businessId });
        }

        return { success: true, orderId: input.orderId };
      });
    }),

  updateOrderStatus: memberProcedure
    .input(z.object({
      orderId: z.string().uuid(),
      status: z.enum(["preparing", "ready", "delivered"]),
    }))
    .mutation(async ({ input, ctx }) => {
      requireCan(ctx.ability, "update", "Store");

      await ctx.db.transaction(async (tx) => {
        // Locked, so an overlapping cancel is waited for and then refused below.
        const [order] = await tx.select({ id: storeOrders.id, status: storeOrders.status })
          .from(storeOrders)
          .where(and(
            eq(storeOrders.id, input.orderId),
            eq(storeOrders.businessId, ctx.businessId),
          ))
          .for("update")
          .limit(1);

        if (!order) throw new TRPCError({ code: "NOT_FOUND", message: "Order not found" });
        if (order.status === "cancelled") {
          throw new TRPCError({ code: "BAD_REQUEST", message: "Cannot update a cancelled order" });
        }

        await tx.update(storeOrders)
          .set({ status: input.status, updatedAt: new Date() })
          .where(eq(storeOrders.id, input.orderId));
      });

      return { success: true, status: input.status };
    }),
});
