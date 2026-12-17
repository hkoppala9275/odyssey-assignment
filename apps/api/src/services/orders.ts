import { and, asc, desc, eq } from "drizzle-orm";
import type { Executor } from "../db/client";
import { customers, orderEvents, orderItems, orders, quotes, type QuoteLine } from "../db/schema";
import { DomainError, notFound } from "../domain/errors";
import { allowedActions, nextStatus, type OrderAction, type OrderStatus } from "../domain/lifecycle";
import { evaluateOrder, formatEuros, type FulfillmentType } from "../domain/ordering";
import { isUniqueViolation, sha256Hex, type Ctx } from "./context";
import { getSettings, listMenu } from "./settings";

export const QUOTE_TTL_MINUTES = 15;

type ExCtx = Omit<Ctx, "db"> & { db: Executor };

export type QuoteInput = {
  customerId: string;
  fulfillmentType: FulfillmentType;
  deliveryAddress?: string | null;
  lines: QuoteLine[];
};

async function assertCustomer(db: Executor, restaurantId: string, customerId: string) {
  const [c] = await db
    .select({ id: customers.id })
    .from(customers)
    .where(and(eq(customers.id, customerId), eq(customers.restaurantId, restaurantId)));
  if (!c) throw notFound("Customer");
}

/** Prices a cart server-side and stores the quote. Ineligible carts are rejected with every blocker. */
export async function createQuote(ctx: ExCtx, input: QuoteInput) {
  await assertCustomer(ctx.db, ctx.restaurantId, input.customerId);
  const now = ctx.clock.now();
  const { settings } = await getSettings(ctx.db, ctx.restaurantId);
  const menu = await listMenu(ctx.db, ctx.restaurantId);
  const ev = evaluateOrder({ settings, menu, type: input.fulfillmentType, lines: input.lines, deliveryAddress: input.deliveryAddress, now });
  if (!ev.ok) {
    throw new DomainError("ORDER_INELIGIBLE", "This order cannot be placed", { blockers: ev.blockers });
  }
  const [quote] = await ctx.db
    .insert(quotes)
    .values({
      id: crypto.randomUUID(),
      restaurantId: ctx.restaurantId,
      customerId: input.customerId,
      fulfillmentType: input.fulfillmentType,
      deliveryAddress: input.fulfillmentType === "delivery" ? input.deliveryAddress!.trim() : null,
      lines: ev.lines.map((l) => ({ menuItemId: l.menuItemId, quantity: l.quantity })),
      subtotalCents: ev.subtotalCents,
      deliveryFeeCents: ev.deliveryFeeCents,
      totalCents: ev.totalCents,
      fulfillmentAt: ev.fulfillmentAt,
      createdAt: now,
      expiresAt: new Date(now.getTime() + QUOTE_TTL_MINUTES * 60_000),
    })
    .returning();
  return { ...quote!, lines: ev.lines };
}

export type SubmitInput = { quoteId: string; notes?: string; idempotencyKey: string };

/**
 * Turns a quote into an order, exactly once per idempotency key.
 *
 * - Same key + same payload → the original order is returned (replayed: true).
 * - Same key + different payload → IDEMPOTENCY_KEY_REUSED.
 * - Menu/settings are revalidated now; a different total → QUOTE_CHANGED (re-quote and review).
 * - A unique index on quote_id means one quote can never yield two orders,
 *   even across different keys or concurrent requests.
 */
export async function submitOrder(ctx: Ctx, input: SubmitInput) {
  const requestHash = await sha256Hex(JSON.stringify({ quoteId: input.quoteId, notes: input.notes ?? "" }));

  const replay = await findByIdempotencyKey(ctx.db, ctx.restaurantId, input.idempotencyKey, requestHash);
  if (replay) return replay;

  try {
    return await ctx.db.transaction(async (tx) => {
      const now = ctx.clock.now();
      const [quote] = await tx
        .select()
        .from(quotes)
        .where(and(eq(quotes.id, input.quoteId), eq(quotes.restaurantId, ctx.restaurantId)));
      if (!quote) throw notFound("Quote");

      const [used] = await tx.select({ id: orders.id }).from(orders).where(eq(orders.quoteId, quote.id));
      if (used) throw new DomainError("QUOTE_ALREADY_USED", "This quote already produced an order", { orderId: used.id });
      if (now > quote.expiresAt) throw new DomainError("QUOTE_EXPIRED", "Quote expired; request a new quote");

      const { settings } = await getSettings(tx, ctx.restaurantId);
      const menu = await listMenu(tx, ctx.restaurantId);
      const ev = evaluateOrder({
        settings, menu, type: quote.fulfillmentType, lines: quote.lines, deliveryAddress: quote.deliveryAddress, now,
      });
      if (!ev.ok) {
        throw new DomainError("ORDER_INELIGIBLE", "This order can no longer be placed", { blockers: ev.blockers });
      }
      if (ev.totalCents !== quote.totalCents || ev.subtotalCents !== quote.subtotalCents || ev.deliveryFeeCents !== quote.deliveryFeeCents) {
        throw new DomainError("QUOTE_CHANGED", `Price changed from ${formatEuros(quote.totalCents)} to ${formatEuros(ev.totalCents)}; review a new quote`, {
          quoted: { subtotalCents: quote.subtotalCents, deliveryFeeCents: quote.deliveryFeeCents, totalCents: quote.totalCents },
          current: { subtotalCents: ev.subtotalCents, deliveryFeeCents: ev.deliveryFeeCents, totalCents: ev.totalCents, lines: ev.lines },
        });
      }

      const status: OrderStatus = settings.autoAccept ? "accepted" : "pending";
      const orderId = crypto.randomUUID();
      await tx.insert(orders).values({
        id: orderId,
        restaurantId: ctx.restaurantId,
        customerId: quote.customerId,
        quoteId: quote.id,
        fulfillmentType: quote.fulfillmentType,
        deliveryAddress: quote.deliveryAddress,
        status,
        subtotalCents: ev.subtotalCents,
        deliveryFeeCents: ev.deliveryFeeCents,
        totalCents: ev.totalCents,
        fulfillmentAt: ev.fulfillmentAt,
        notes: input.notes ?? "",
        idempotencyKey: input.idempotencyKey,
        requestHash,
        createdAt: now,
        updatedAt: now,
      });
      await tx.insert(orderItems).values(
        ev.lines.map((l) => ({
          id: crypto.randomUUID(),
          orderId,
          menuItemId: l.menuItemId,
          nameSnapshot: l.name,
          unitPriceCents: l.unitPriceCents,
          quantity: l.quantity,
          lineTotalCents: l.lineTotalCents,
        })),
      );
      await tx.insert(orderEvents).values({
        id: crypto.randomUUID(),
        orderId,
        action: "create",
        fromStatus: null,
        toStatus: status,
        orderVersion: 1,
        actor: ctx.actor,
        reason: settings.autoAccept ? "auto-accept enabled" : null,
        createdAt: now,
      });
      return { order: await getOrder(tx, ctx.restaurantId, orderId), replayed: false };
    });
  } catch (err) {
    // A concurrent request with the same key (or quote) may have won the race. Whether we saw it
    // as a unique violation or as "quote already used", resolve against the winner's key first.
    const lostRace = isUniqueViolation(err) || (err instanceof DomainError && err.code === "QUOTE_ALREADY_USED");
    if (lostRace) {
      const winner = await findByIdempotencyKey(ctx.db, ctx.restaurantId, input.idempotencyKey, requestHash);
      if (winner) return winner;
      const [used] = await ctx.db.select({ id: orders.id }).from(orders).where(eq(orders.quoteId, input.quoteId));
      throw new DomainError("QUOTE_ALREADY_USED", "This quote already produced an order", { orderId: used?.id ?? null });
    }
    throw err;
  }
}

async function findByIdempotencyKey(db: Executor, restaurantId: string, key: string, requestHash: string) {
  const [existing] = await db
    .select({ id: orders.id, requestHash: orders.requestHash })
    .from(orders)
    .where(and(eq(orders.restaurantId, restaurantId), eq(orders.idempotencyKey, key)));
  if (!existing) return null;
  if (existing.requestHash !== requestHash) {
    throw new DomainError("IDEMPOTENCY_KEY_REUSED", "This Idempotency-Key was already used with a different request", {
      orderId: existing.id,
    });
  }
  return { order: await getOrder(db, restaurantId, existing.id), replayed: true };
}

/** Restaurant-scoped: another restaurant's order is indistinguishable from a missing one. */
export async function getOrder(db: Executor, restaurantId: string, orderId: string) {
  const [order] = await db
    .select()
    .from(orders)
    .where(and(eq(orders.id, orderId), eq(orders.restaurantId, restaurantId)));
  if (!order) throw notFound("Order");
  const items = await db.select().from(orderItems).where(eq(orderItems.orderId, orderId)).orderBy(asc(orderItems.nameSnapshot));
  const history = await db.select().from(orderEvents).where(eq(orderEvents.orderId, orderId)).orderBy(asc(orderEvents.orderVersion));
  const [customer] = await db
    .select({ id: customers.id, name: customers.name, phone: customers.phone, notes: customers.notes })
    .from(customers)
    .where(eq(customers.id, order.customerId));
  const { idempotencyKey: _k, requestHash: _h, ...publicOrder } = order;
  return { ...publicOrder, customer: customer ?? null, items, history, allowedActions: allowedActions(order.status) };
}

export async function listOrders(db: Executor, restaurantId: string, opts: { status?: OrderStatus; limit?: number } = {}) {
  const where = opts.status
    ? and(eq(orders.restaurantId, restaurantId), eq(orders.status, opts.status))
    : eq(orders.restaurantId, restaurantId);
  const rows = await db
    .select({
      id: orders.id,
      status: orders.status,
      fulfillmentType: orders.fulfillmentType,
      totalCents: orders.totalCents,
      fulfillmentAt: orders.fulfillmentAt,
      createdAt: orders.createdAt,
      version: orders.version,
      customerName: customers.name,
    })
    .from(orders)
    .innerJoin(customers, eq(customers.id, orders.customerId))
    .where(where)
    .orderBy(desc(orders.createdAt))
    .limit(Math.min(opts.limit ?? 50, 200));
  return rows.map((r) => ({ ...r, allowedActions: allowedActions(r.status) }));
}

/**
 * Applies a lifecycle action. `expectedVersion` is the order version the
 * operator saw; if the order moved on, the action is refused (no silent overwrite).
 */
export async function applyOrderAction(
  ctx: ExCtx,
  input: { orderId: string; action: OrderAction; expectedVersion: number; reason?: string },
) {
  const run = async (tx: Executor) => {
    const now = ctx.clock.now();
    const [order] = await tx
      .select()
      .from(orders)
      .where(and(eq(orders.id, input.orderId), eq(orders.restaurantId, ctx.restaurantId)));
    if (!order) throw notFound("Order");
    if (order.version !== input.expectedVersion) {
      throw new DomainError("VERSION_CONFLICT", "Order changed since you loaded it; review its current state", {
        currentVersion: order.version,
        currentStatus: order.status,
        allowedActions: allowedActions(order.status),
      });
    }
    const to = nextStatus(order.status, input.action);
    const [updated] = await tx
      .update(orders)
      .set({ status: to, version: order.version + 1, updatedAt: now })
      .where(and(eq(orders.id, order.id), eq(orders.version, input.expectedVersion)))
      .returning({ id: orders.id });
    if (!updated) {
      const [fresh] = await tx.select().from(orders).where(eq(orders.id, order.id));
      throw new DomainError("VERSION_CONFLICT", "Order changed since you loaded it; review its current state", {
        currentVersion: fresh?.version,
        currentStatus: fresh?.status,
        allowedActions: fresh ? allowedActions(fresh.status) : [],
      });
    }
    await tx.insert(orderEvents).values({
      id: crypto.randomUUID(),
      orderId: order.id,
      action: input.action,
      fromStatus: order.status,
      toStatus: to,
      orderVersion: order.version + 1,
      actor: ctx.actor,
      reason: input.reason ?? null,
      createdAt: now,
    });
    return getOrder(tx, ctx.restaurantId, order.id);
  };
  // On a pool this opens a transaction; inside a caller's transaction it becomes a savepoint.
  return (ctx.db as Ctx["db"]).transaction(run);
}
