import { z } from "@hono/zod-openapi";
import { createSelectSchema } from "drizzle-zod";
import {
  agentOperations, customers, menuItems, orderEvents, orderItems, orders, quotes, restaurants,
} from "../db/schema";
import { ORDER_ACTIONS } from "../domain/lifecycle";
import { MAX_QUANTITY } from "../domain/ordering";
import { settingsPatchSchema, settingsSchema } from "../domain/settings";

/**
 * API schemas are derived from the Drizzle tables (drizzle-zod), with
 * timestamps overridden to ISO strings because that is what JSON carries.
 */
const iso = z.string().openapi({ format: "date-time" });
const ts = { createdAt: iso, updatedAt: iso };

export const ErrorSchema = z
  .object({ error: z.object({ code: z.string(), message: z.string(), details: z.any().nullable() }) })
  .openapi("Error");

export const RestaurantSchema = createSelectSchema(restaurants, { createdAt: iso }).openapi("Restaurant");
// Rebuilt with the OpenAPI-extended z: zod v4 attaches .openapi() per instance, so schemas
// created in the domain layer (before this module loads) cannot be annotated directly.
export const SettingsSchema = z.object(settingsSchema.shape).strict().openapi("Settings");
export const SettingsPatchSchema = z.object(settingsPatchSchema.shape).strict().openapi("SettingsPatch");
export const SettingsViewSchema = z
  .object({ settings: SettingsSchema, version: z.number().int(), updatedAt: iso })
  .openapi("SettingsView");
export const SettingsUpdateSchema = z
  .object({
    expectedVersion: z.number().int().openapi({ description: "Settings version you observed; a mismatch returns 409 VERSION_CONFLICT" }),
    changes: SettingsPatchSchema,
  })
  .openapi("SettingsUpdate");
export const SettingsUpdateResultSchema = SettingsViewSchema.extend({ changed: z.array(z.string()) }).openapi("SettingsUpdateResult");

export const MenuItemSchema = createSelectSchema(menuItems, { updatedAt: iso }).openapi("MenuItem");
export const MenuItemPatchSchema = z
  .object({
    name: z.string().min(1).max(120).optional(),
    description: z.string().max(500).optional(),
    priceCents: z.number().int().min(0).max(1_000_000).optional(),
    available: z.boolean().optional(),
  })
  .strict()
  .refine((p) => Object.keys(p).length > 0, "no changes")
  .openapi("MenuItemPatch");
export const CustomerSchema = createSelectSchema(customers).openapi("Customer");

export const QuoteLineSchema = z.object({
  menuItemId: z.string().uuid(),
  quantity: z.number().int().min(1).max(MAX_QUANTITY),
});
export const QuoteRequestSchema = z
  .object({
    customerId: z.string().uuid(),
    fulfillmentType: z.enum(["pickup", "delivery"]),
    deliveryAddress: z.string().max(300).optional(),
    lines: z.array(QuoteLineSchema).min(1).max(50),
  })
  .openapi("QuoteRequest");
const PricedLineSchema = z.object({
  menuItemId: z.string(), name: z.string(), unitPriceCents: z.number().int(), quantity: z.number().int(), lineTotalCents: z.number().int(),
});
export const QuoteSchema = createSelectSchema(quotes, { createdAt: iso, expiresAt: iso, fulfillmentAt: iso })
  .extend({ lines: z.array(PricedLineSchema) })
  .openapi("Quote");

export const OrderSubmitSchema = z
  .object({ quoteId: z.string().uuid(), notes: z.string().max(500).optional() })
  .openapi("OrderSubmit");

const OrderBase = createSelectSchema(orders, { ...ts, fulfillmentAt: iso }).omit({ idempotencyKey: true, requestHash: true });
export const OrderItemSchema = createSelectSchema(orderItems).openapi("OrderItem");
export const OrderEventSchema = createSelectSchema(orderEvents, { createdAt: iso }).openapi("OrderEvent");
export const OrderActionEnum = z.enum(ORDER_ACTIONS as [string, ...string[]]);
export const OrderDetailSchema = OrderBase.extend({
  customer: z.object({ id: z.string(), name: z.string(), phone: z.string(), notes: z.string() }).nullable(),
  items: z.array(OrderItemSchema),
  history: z.array(OrderEventSchema),
  allowedActions: z.array(OrderActionEnum),
}).openapi("OrderDetail");
export const OrderSubmitResultSchema = z.object({ order: OrderDetailSchema, replayed: z.boolean() }).openapi("OrderSubmitResult");
export const OrderSummarySchema = OrderBase.pick({
  id: true, status: true, fulfillmentType: true, totalCents: true, fulfillmentAt: true, createdAt: true, version: true,
}).extend({ customerName: z.string(), allowedActions: z.array(OrderActionEnum) }).openapi("OrderSummary");
export const OrderActionRequestSchema = z
  .object({ action: OrderActionEnum, expectedVersion: z.number().int(), reason: z.string().max(200).optional() })
  .openapi("OrderActionRequest");

export const DiagnosisSchema = z.object({}).passthrough().openapi("Diagnosis");

export const ChatRequestSchema = z
  .object({
    messages: z.array(z.object({ role: z.enum(["user", "assistant"]), content: z.string().min(1).max(4000) })).min(1).max(40),
  })
  .openapi("ChatRequest");
const TraceStepSchema = z.object({
  step: z.number().int(),
  text: z.string().optional(),
  toolCalls: z.array(z.object({ toolCallId: z.string(), toolName: z.string(), input: z.any() })),
  toolResults: z.array(z.object({ toolCallId: z.string(), toolName: z.string(), output: z.any() })),
});
export const ChatResultSchema = z
  .object({
    runId: z.string(),
    reply: z.string(),
    stopReason: z.enum(["completed", "step_limit", "tool_failure_budget", "model_error"]),
    steps: z.array(TraceStepSchema),
    proposals: z.array(z.object({ operationId: z.string(), summary: z.string(), diff: z.any() })),
  })
  .openapi("ChatResult");
export const OperationSchema = createSelectSchema(agentOperations, { createdAt: iso, expiresAt: iso, decidedAt: iso.nullable() })
  .openapi("Operation");
export const OperationOutcomeSchema = z
  .object({ operation: OperationSchema, outcome: z.enum(["executed", "failed", "expired"]) })
  .openapi("OperationOutcome");
