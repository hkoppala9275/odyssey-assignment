import type { QuoteLine } from "../db/schema";
import { isOpenAt, localParts } from "./hours";
import type { Settings } from "./settings";

/**
 * Pure ordering rules. No I/O: the same function backs quotes, order
 * submission (revalidation) and the assistant's diagnosis tool, so there is
 * exactly one definition of "can this be ordered right now".
 */

export type FulfillmentType = "pickup" | "delivery";
export const MAX_QUANTITY = 50;

export type MenuItemLite = { id: string; name: string; priceCents: number; available: boolean };

export type Blocker =
  | { code: "ACCEPTING_ORDERS_DISABLED"; message: string }
  | { code: "FULFILLMENT_TYPE_DISABLED"; message: string; fulfillmentType: FulfillmentType }
  | { code: "CLOSED_AT_FULFILLMENT_TIME"; message: string; fulfillmentAtLocal: string; timezone: string }
  | { code: "NO_AVAILABLE_ITEMS"; message: string }
  | { code: "EMPTY_CART"; message: string }
  | { code: "INVALID_QUANTITY"; message: string; menuItemId: string; quantity: number }
  | { code: "UNKNOWN_ITEM"; message: string; menuItemId: string }
  | { code: "ITEM_UNAVAILABLE"; message: string; menuItemId: string; name: string }
  | { code: "BELOW_MINIMUM_SUBTOTAL"; message: string; minimumCents: number; subtotalCents: number }
  | { code: "DELIVERY_ADDRESS_REQUIRED"; message: string };

export type PricedLine = {
  menuItemId: string;
  name: string;
  unitPriceCents: number;
  quantity: number;
  lineTotalCents: number;
};

export type Evaluation = {
  ok: boolean;
  blockers: Blocker[];
  fulfillmentAt: Date;
  lines: PricedLine[];
  subtotalCents: number;
  deliveryFeeCents: number;
  totalCents: number;
};

export const formatEuros = (cents: number) => `€${(cents / 100).toFixed(2)}`;

export function fulfillmentTime(settings: Settings, now: Date): Date {
  return new Date(now.getTime() + settings.prepTimeMinutes * 60_000);
}

/** Restaurant-level blockers that apply regardless of cart contents. */
export function restaurantBlockers(
  settings: Settings,
  menu: MenuItemLite[],
  type: FulfillmentType,
  now: Date,
): Blocker[] {
  const blockers: Blocker[] = [];
  if (!settings.acceptingOrders) {
    blockers.push({ code: "ACCEPTING_ORDERS_DISABLED", message: "The restaurant is not accepting new orders" });
  }
  const typeEnabled = type === "pickup" ? settings.pickupEnabled : settings.deliveryEnabled;
  if (!typeEnabled) {
    blockers.push({ code: "FULFILLMENT_TYPE_DISABLED", message: `${type} is disabled`, fulfillmentType: type });
  }
  const at = fulfillmentTime(settings, now);
  if (!isOpenAt(settings.weeklyHours, settings.timezone, at)) {
    blockers.push({
      code: "CLOSED_AT_FULFILLMENT_TIME",
      message: `Earliest ${type} time (now + ${settings.prepTimeMinutes} min prep) is outside opening hours`,
      fulfillmentAtLocal: localParts(at, settings.timezone).label,
      timezone: settings.timezone,
    });
  }
  if (!menu.some((m) => m.available)) {
    blockers.push({ code: "NO_AVAILABLE_ITEMS", message: "No menu items are currently available" });
  }
  return blockers;
}

/** Merge duplicate lines so a cart cannot dodge quantity limits by splitting. */
export function normalizeLines(lines: QuoteLine[]): QuoteLine[] {
  const merged = new Map<string, number>();
  for (const l of lines) merged.set(l.menuItemId, (merged.get(l.menuItemId) ?? 0) + l.quantity);
  return [...merged].map(([menuItemId, quantity]) => ({ menuItemId, quantity }));
}

export function evaluateOrder(input: {
  settings: Settings;
  menu: MenuItemLite[];
  type: FulfillmentType;
  lines: QuoteLine[];
  deliveryAddress?: string | null;
  now: Date;
}): Evaluation {
  const { settings, menu, type, now } = input;
  const blockers = restaurantBlockers(settings, menu, type, now).filter((b) => b.code !== "NO_AVAILABLE_ITEMS");
  const lines = normalizeLines(input.lines);
  const byId = new Map(menu.map((m) => [m.id, m]));

  if (lines.length === 0) blockers.push({ code: "EMPTY_CART", message: "Order has no items" });
  if (type === "delivery" && !input.deliveryAddress?.trim()) {
    blockers.push({ code: "DELIVERY_ADDRESS_REQUIRED", message: "Delivery orders need an address" });
  }

  const priced: PricedLine[] = [];
  for (const line of lines) {
    if (!Number.isInteger(line.quantity) || line.quantity < 1 || line.quantity > MAX_QUANTITY) {
      blockers.push({
        code: "INVALID_QUANTITY",
        message: `Quantity must be an integer from 1 to ${MAX_QUANTITY}`,
        menuItemId: line.menuItemId,
        quantity: line.quantity,
      });
      continue;
    }
    const item = byId.get(line.menuItemId);
    if (!item) {
      blockers.push({ code: "UNKNOWN_ITEM", message: "Item is not on this restaurant's menu", menuItemId: line.menuItemId });
      continue;
    }
    if (!item.available) {
      blockers.push({ code: "ITEM_UNAVAILABLE", message: `${item.name} is unavailable`, menuItemId: item.id, name: item.name });
      continue;
    }
    priced.push({
      menuItemId: item.id,
      name: item.name,
      unitPriceCents: item.priceCents,
      quantity: line.quantity,
      lineTotalCents: item.priceCents * line.quantity,
    });
  }

  const subtotalCents = priced.reduce((s, l) => s + l.lineTotalCents, 0);
  const minimum = type === "pickup" ? settings.pickupMinSubtotalCents : settings.deliveryMinSubtotalCents;
  const lineProblems = blockers.some((b) => ["INVALID_QUANTITY", "UNKNOWN_ITEM", "ITEM_UNAVAILABLE"].includes(b.code));
  if (!lineProblems && lines.length > 0 && subtotalCents < minimum) {
    blockers.push({
      code: "BELOW_MINIMUM_SUBTOTAL",
      message: `${type} minimum is ${formatEuros(minimum)}; subtotal is ${formatEuros(subtotalCents)}`,
      minimumCents: minimum,
      subtotalCents,
    });
  }
  const deliveryFeeCents = type === "delivery" ? settings.deliveryFeeCents : 0;

  return {
    ok: blockers.length === 0,
    blockers,
    fulfillmentAt: fulfillmentTime(settings, now),
    lines: priced,
    subtotalCents,
    deliveryFeeCents,
    totalCents: subtotalCents + deliveryFeeCents,
  };
}
