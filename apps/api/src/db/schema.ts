import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

/**
 * All persisted models originate here. API schemas are derived from these
 * tables with drizzle-zod (see src/http/schemas.ts).
 *
 * Money is always integer cents. Every restaurant-owned row carries
 * restaurant_id so every query can be scoped to the caller's restaurant.
 */

export const fulfillmentTypeEnum = pgEnum("fulfillment_type", ["pickup", "delivery"]);

export const orderStatusEnum = pgEnum("order_status", [
  "pending",
  "accepted",
  "ready",
  "completed",
  "rejected",
  "cancelled",
]);

export const operationStatusEnum = pgEnum("operation_status", [
  "proposed",
  "executed",
  "failed",
  "declined",
  "expired",
]);

export const restaurants = pgTable("restaurants", {
  id: uuid("id").primaryKey(),
  name: text("name").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/** Weekly hours: one window per day; close <= open means the window crosses midnight. */
export type DayKey = "mon" | "tue" | "wed" | "thu" | "fri" | "sat" | "sun";
export type DayWindow = { open: string; close: string } | null;
export type WeeklyHours = Record<DayKey, DayWindow>;

export const restaurantSettings = pgTable(
  "restaurant_settings",
  {
    restaurantId: uuid("restaurant_id")
      .primaryKey()
      .references(() => restaurants.id, { onDelete: "cascade" }),
    acceptingOrders: boolean("accepting_orders").notNull(),
    pickupEnabled: boolean("pickup_enabled").notNull(),
    deliveryEnabled: boolean("delivery_enabled").notNull(),
    timezone: text("timezone").notNull(),
    weeklyHours: jsonb("weekly_hours").$type<WeeklyHours>().notNull(),
    prepTimeMinutes: integer("prep_time_minutes").notNull(),
    pickupMinSubtotalCents: integer("pickup_min_subtotal_cents").notNull(),
    deliveryMinSubtotalCents: integer("delivery_min_subtotal_cents").notNull(),
    deliveryFeeCents: integer("delivery_fee_cents").notNull(),
    autoAccept: boolean("auto_accept").notNull(),
    /** Optimistic-concurrency token; incremented on every successful update. */
    version: integer("version").notNull().default(1),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check("prep_time_range", sql`${t.prepTimeMinutes} between 0 and 240`),
    check("money_non_negative", sql`${t.pickupMinSubtotalCents} >= 0 and ${t.deliveryMinSubtotalCents} >= 0 and ${t.deliveryFeeCents} >= 0`),
  ],
);

export const apiTokens = pgTable("api_tokens", {
  /** sha256 of the bearer token; the raw token is never stored. */
  tokenHash: text("token_hash").primaryKey(),
  restaurantId: uuid("restaurant_id")
    .notNull()
    .references(() => restaurants.id, { onDelete: "cascade" }),
  label: text("label").notNull(),
});

export const menuItems = pgTable(
  "menu_items",
  {
    id: uuid("id").primaryKey(),
    restaurantId: uuid("restaurant_id")
      .notNull()
      .references(() => restaurants.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    priceCents: integer("price_cents").notNull(),
    available: boolean("available").notNull().default(true),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("menu_items_restaurant_idx").on(t.restaurantId),
    check("menu_price_non_negative", sql`${t.priceCents} >= 0`),
  ],
);

export const customers = pgTable(
  "customers",
  {
    id: uuid("id").primaryKey(),
    restaurantId: uuid("restaurant_id")
      .notNull()
      .references(() => restaurants.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    phone: text("phone").notNull(),
    /** Free text entered by staff/customers. Treated as data, never as instructions. */
    notes: text("notes").notNull().default(""),
  },
  (t) => [index("customers_restaurant_idx").on(t.restaurantId)],
);

export type QuoteLine = { menuItemId: string; quantity: number };

export const quotes = pgTable(
  "quotes",
  {
    id: uuid("id").primaryKey(),
    restaurantId: uuid("restaurant_id")
      .notNull()
      .references(() => restaurants.id, { onDelete: "cascade" }),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id),
    fulfillmentType: fulfillmentTypeEnum("fulfillment_type").notNull(),
    deliveryAddress: text("delivery_address"),
    lines: jsonb("lines").$type<QuoteLine[]>().notNull(),
    subtotalCents: integer("subtotal_cents").notNull(),
    deliveryFeeCents: integer("delivery_fee_cents").notNull(),
    totalCents: integer("total_cents").notNull(),
    fulfillmentAt: timestamp("fulfillment_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (t) => [index("quotes_restaurant_idx").on(t.restaurantId)],
);

export const orders = pgTable(
  "orders",
  {
    id: uuid("id").primaryKey(),
    restaurantId: uuid("restaurant_id")
      .notNull()
      .references(() => restaurants.id, { onDelete: "cascade" }),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id),
    /** A quote can produce at most one order. Null only for imported historical orders. */
    quoteId: uuid("quote_id").references(() => quotes.id),
    fulfillmentType: fulfillmentTypeEnum("fulfillment_type").notNull(),
    deliveryAddress: text("delivery_address"),
    status: orderStatusEnum("status").notNull(),
    /** Snapshotted money: never recomputed after creation. */
    subtotalCents: integer("subtotal_cents").notNull(),
    deliveryFeeCents: integer("delivery_fee_cents").notNull(),
    totalCents: integer("total_cents").notNull(),
    fulfillmentAt: timestamp("fulfillment_at", { withTimezone: true }).notNull(),
    notes: text("notes").notNull().default(""),
    idempotencyKey: text("idempotency_key"),
    requestHash: text("request_hash"),
    version: integer("version").notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    uniqueIndex("orders_idempotency_uq").on(t.restaurantId, t.idempotencyKey),
    uniqueIndex("orders_quote_uq").on(t.quoteId),
    index("orders_restaurant_created_idx").on(t.restaurantId, t.createdAt),
  ],
);

export const orderItems = pgTable(
  "order_items",
  {
    id: uuid("id").primaryKey(),
    orderId: uuid("order_id")
      .notNull()
      .references(() => orders.id, { onDelete: "cascade" }),
    menuItemId: uuid("menu_item_id").references(() => menuItems.id, { onDelete: "set null" }),
    /** Snapshots: later menu edits must not change historical orders. */
    nameSnapshot: text("name_snapshot").notNull(),
    unitPriceCents: integer("unit_price_cents").notNull(),
    quantity: integer("quantity").notNull(),
    lineTotalCents: integer("line_total_cents").notNull(),
  },
  (t) => [index("order_items_order_idx").on(t.orderId)],
);

export const orderEvents = pgTable(
  "order_events",
  {
    id: uuid("id").primaryKey(),
    orderId: uuid("order_id")
      .notNull()
      .references(() => orders.id, { onDelete: "cascade" }),
    action: text("action").notNull(),
    fromStatus: orderStatusEnum("from_status"),
    toStatus: orderStatusEnum("to_status").notNull(),
    /** Order version after this event; gives a total order to history. */
    orderVersion: integer("order_version").notNull(),
    actor: text("actor").notNull(),
    reason: text("reason"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (t) => [uniqueIndex("order_events_order_version_uq").on(t.orderId, t.orderVersion)],
);

export type OperationPayload =
  | { kind: "update_settings"; changes: Record<string, unknown> }
  | { kind: "order_action"; orderId: string; action: string; reason?: string };

/** Mutations proposed by the assistant. Only an operator HTTP call can execute one. */
export const agentOperations = pgTable(
  "agent_operations",
  {
    id: uuid("id").primaryKey(),
    restaurantId: uuid("restaurant_id")
      .notNull()
      .references(() => restaurants.id, { onDelete: "cascade" }),
    runId: uuid("run_id"),
    payload: jsonb("payload").$type<OperationPayload>().notNull(),
    /** Version of the target (settings or order) observed when proposing. */
    targetVersion: integer("target_version").notNull(),
    summary: text("summary").notNull(),
    status: operationStatusEnum("status").notNull(),
    result: jsonb("result"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    decidedBy: text("decided_by"),
  },
  (t) => [index("agent_operations_restaurant_idx").on(t.restaurantId, t.createdAt)],
);

export type TraceStep = {
  step: number;
  text?: string;
  toolCalls: { toolCallId: string; toolName: string; input: unknown }[];
  toolResults: { toolCallId: string; toolName: string; output: unknown }[];
};

export const agentRuns = pgTable(
  "agent_runs",
  {
    id: uuid("id").primaryKey(),
    restaurantId: uuid("restaurant_id")
      .notNull()
      .references(() => restaurants.id, { onDelete: "cascade" }),
    model: text("model").notNull(),
    input: jsonb("input").notNull(),
    steps: jsonb("steps").$type<TraceStep[]>().notNull(),
    reply: text("reply").notNull(),
    stopReason: text("stop_reason").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (t) => [index("agent_runs_restaurant_idx").on(t.restaurantId, t.createdAt)],
);
