import { and, eq } from "drizzle-orm";
import type { Executor } from "../db/client";
import { menuItems, restaurantSettings, restaurants } from "../db/schema";
import { DomainError, notFound } from "../domain/errors";
import { formatEuros, restaurantBlockers, type FulfillmentType } from "../domain/ordering";
import { evaluateOrder } from "../domain/ordering";
import { applySettingsPatch, pickSettings, type Settings } from "../domain/settings";
import { localParts, isOpenAt } from "../domain/hours";
import type { QuoteLine } from "../db/schema";
import type { Ctx } from "./context";

export type SettingsView = { settings: Settings; version: number; updatedAt: Date };

export async function getSettings(db: Executor, restaurantId: string): Promise<SettingsView> {
  const [row] = await db.select().from(restaurantSettings).where(eq(restaurantSettings.restaurantId, restaurantId));
  if (!row) throw notFound("Restaurant settings");
  return { settings: pickSettings(row), version: row.version, updatedAt: row.updatedAt };
}

/**
 * Optimistic concurrency: the caller states which version it observed. If
 * anyone changed settings since, nothing is written and the caller receives
 * the current state to review. Invalid patches never reach the database.
 */
export async function updateSettings(
  ctx: Pick<Ctx, "restaurantId" | "clock"> & { db: Executor },
  patch: unknown,
  expectedVersion: number,
) {
  const current = await getSettings(ctx.db, ctx.restaurantId);
  if (current.version !== expectedVersion) {
    throw versionConflict(current);
  }
  const { next, changed } = applySettingsPatch(current.settings, patch);
  const [row] = await ctx.db
    .update(restaurantSettings)
    .set({ ...next, version: current.version + 1, updatedAt: ctx.clock.now() })
    .where(and(eq(restaurantSettings.restaurantId, ctx.restaurantId), eq(restaurantSettings.version, expectedVersion)))
    .returning();
  if (!row) {
    // Lost a race between our read and our write.
    throw versionConflict(await getSettings(ctx.db, ctx.restaurantId));
  }
  return { settings: pickSettings(row), version: row.version, updatedAt: row.updatedAt, changed };
}

function versionConflict(current: SettingsView) {
  return new DomainError("VERSION_CONFLICT", "Settings changed since you loaded them; review the current values and retry", {
    currentVersion: current.version,
    current: current.settings,
  });
}

export async function listMenu(db: Executor, restaurantId: string) {
  return db.select().from(menuItems).where(eq(menuItems.restaurantId, restaurantId)).orderBy(menuItems.name);
}

/** Menu edits never touch existing orders (they hold snapshots); open quotes will need review. */
export async function updateMenuItem(
  ctx: Pick<Ctx, "restaurantId" | "clock"> & { db: Executor },
  itemId: string,
  patch: { name?: string; description?: string; priceCents?: number; available?: boolean },
) {
  const [row] = await ctx.db
    .update(menuItems)
    .set({ ...patch, updatedAt: ctx.clock.now() })
    .where(and(eq(menuItems.id, itemId), eq(menuItems.restaurantId, ctx.restaurantId)))
    .returning();
  if (!row) throw notFound("Menu item");
  return row;
}

export async function getRestaurant(db: Executor, restaurantId: string) {
  const [row] = await db.select().from(restaurants).where(eq(restaurants.id, restaurantId));
  if (!row) throw notFound("Restaurant");
  return row;
}

/**
 * Explains, from live data, whether each fulfillment type can be ordered now.
 * Uses the same rule functions as quoting and submission.
 */
export async function diagnoseOrdering(
  ctx: Pick<Ctx, "restaurantId" | "clock"> & { db: Executor },
  opts: { fulfillmentType?: FulfillmentType; cart?: { lines: QuoteLine[]; deliveryAddress?: string } } = {},
) {
  const now = ctx.clock.now();
  const { settings, version } = await getSettings(ctx.db, ctx.restaurantId);
  const menu = await listMenu(ctx.db, ctx.restaurantId);
  const types: FulfillmentType[] = opts.fulfillmentType ? [opts.fulfillmentType] : ["pickup", "delivery"];

  const fulfillment = types.map((type) => {
    const blockers = opts.cart
      ? evaluateOrder({ settings, menu, type, lines: opts.cart.lines, deliveryAddress: opts.cart.deliveryAddress, now }).blockers
      : restaurantBlockers(settings, menu, type, now);
    const minimum = type === "pickup" ? settings.pickupMinSubtotalCents : settings.deliveryMinSubtotalCents;
    return {
      fulfillmentType: type,
      canOrderNow: blockers.length === 0,
      blockers,
      requirements: {
        minimumSubtotal: formatEuros(minimum),
        minimumSubtotalCents: minimum,
        ...(type === "delivery" ? { deliveryFee: formatEuros(settings.deliveryFeeCents), deliveryFeeCents: settings.deliveryFeeCents } : {}),
      },
    };
  });

  const earliest = new Date(now.getTime() + settings.prepTimeMinutes * 60_000);
  return {
    now: now.toISOString(),
    restaurantLocalTime: localParts(now, settings.timezone).label,
    earliestFulfillmentLocal: localParts(earliest, settings.timezone).label,
    openAtEarliestFulfillment: isOpenAt(settings.weeklyHours, settings.timezone, earliest),
    settingsVersion: version,
    settings,
    availableItemCount: menu.filter((m) => m.available).length,
    unavailableItems: menu.filter((m) => !m.available).map((m) => m.name),
    fulfillment,
  };
}
