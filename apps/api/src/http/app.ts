import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import type { LanguageModel } from "ai";
import { eq, and } from "drizzle-orm";
import type { Context } from "hono";
import { cors } from "hono/cors";
import type { Db } from "../db/client";
import { agentRuns, apiTokens, customers } from "../db/schema";
import { DomainError, notFound } from "../domain/errors";
import type { OrderAction, OrderStatus } from "../domain/lifecycle";
import { runAssistant } from "../agent/assistant";
import { confirmOperation, declineOperation, listOperations } from "../agent/operations";
import { sha256Hex, type Clock } from "../services/context";
import { applyOrderAction, createQuote, getOrder, listOrders, submitOrder } from "../services/orders";
import { diagnoseOrdering, getRestaurant, getSettings, listMenu, updateMenuItem, updateSettings } from "../services/settings";
import * as S from "./schemas";

export type AppDeps = {
  clock: Clock;
  /** Per-request database handle (Workers open one connection per request). */
  getDb: (c: Context) => { db: Db; release?: () => Promise<void> };
  getModel: (c: Context) => LanguageModel | null;
};

type Vars = { db: Db; restaurantId: string; operatorLabel: string };
type Env = { Variables: Vars };

const security = [{ bearerAuth: [] }];
const json = <T extends z.ZodTypeAny>(schema: T, description: string) => ({
  content: { "application/json": { schema } },
  description,
});
const err = (description: string) => json(S.ErrorSchema, description);

export function createApp(deps: AppDeps) {
  const app = new OpenAPIHono<Env>({
    // Request validation failures use the same error envelope as domain errors.
    defaultHook: (result, c) => {
      if (!result.success) {
        return c.json(
          {
            error: {
              code: "VALIDATION_FAILED",
              message: "Request validation failed",
              details: result.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
            },
          },
          400,
        );
      }
    },
  });

  app.use("*", cors({ origin: (o) => o, allowHeaders: ["Authorization", "Content-Type", "Idempotency-Key"] }));

  app.onError((e, c) => {
    if (e instanceof DomainError) return c.json(e.toJSON(), e.status as 400);
    console.error(e);
    return c.json({ error: { code: "INTERNAL", message: "Internal server error", details: null } }, 500);
  });

  app.get("/health", (c) => c.json({ ok: true }));

  // Every other route needs a bearer token; the token alone decides the restaurant.
  app.use("*", async (c, next) => {
    if (c.req.path === "/health" || c.req.path === "/openapi.json" || c.req.method === "OPTIONS") return next();
    const { db, release } = deps.getDb(c);
    try {
      const header = c.req.header("Authorization") ?? "";
      const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
      if (!token) throw new DomainError("UNAUTHORIZED", "Missing bearer token");
      const [row] = await db.select().from(apiTokens).where(eq(apiTokens.tokenHash, await sha256Hex(token)));
      if (!row) throw new DomainError("UNAUTHORIZED", "Unknown token");
      c.set("db", db);
      c.set("restaurantId", row.restaurantId);
      c.set("operatorLabel", row.label);
      await next();
    } finally {
      await release?.();
    }
  });

  const ctx = (c: Context<Env>) => ({
    db: c.get("db"),
    clock: deps.clock,
    restaurantId: c.get("restaurantId"),
    actor: `operator:${c.get("operatorLabel")}`,
    operatorLabel: c.get("operatorLabel"),
  });

  // ---------- Restaurant & settings ----------
  app.openapi(
    createRoute({ method: "get", path: "/me", tags: ["restaurant"], security, responses: { 200: json(S.RestaurantSchema, "Restaurant bound to this token"), 401: err("Unauthorized") } }),
    async (c) => c.json(await getRestaurant(c.get("db"), c.get("restaurantId")) as any, 200),
  );

  app.openapi(
    createRoute({ method: "get", path: "/settings", tags: ["settings"], security, responses: { 200: json(S.SettingsViewSchema, "Current settings and version") } }),
    async (c) => c.json(await getSettings(c.get("db"), c.get("restaurantId")) as any, 200),
  );

  app.openapi(
    createRoute({
      method: "patch", path: "/settings", tags: ["settings"], security,
      request: { body: { content: { "application/json": { schema: S.SettingsUpdateSchema } }, required: true } },
      responses: {
        200: json(S.SettingsUpdateResultSchema, "Updated"),
        400: err("Malformed request"),
        409: err("VERSION_CONFLICT: settings changed since expectedVersion"),
        422: err("INVALID_SETTINGS: previous configuration kept"),
      },
    }),
    async (c) => {
      const body = c.req.valid("json");
      return c.json(await updateSettings(ctx(c), body.changes, body.expectedVersion) as any, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get", path: "/diagnosis", tags: ["settings"], security,
      request: { query: z.object({ fulfillmentType: z.enum(["pickup", "delivery"]).optional() }) },
      responses: { 200: json(S.DiagnosisSchema, "Live ordering blockers per fulfillment type") },
    }),
    async (c) => c.json(await diagnoseOrdering(ctx(c), c.req.valid("query")) as any, 200),
  );

  // ---------- Menu & customers ----------
  app.openapi(
    createRoute({ method: "get", path: "/menu", tags: ["menu"], security, responses: { 200: json(z.array(S.MenuItemSchema), "Menu") } }),
    async (c) => c.json(await listMenu(c.get("db"), c.get("restaurantId")) as any, 200),
  );

  app.openapi(
    createRoute({
      method: "patch", path: "/menu/{id}", tags: ["menu"], security,
      request: { params: z.object({ id: z.string().uuid() }), body: { content: { "application/json": { schema: S.MenuItemPatchSchema } }, required: true } },
      responses: { 200: json(S.MenuItemSchema, "Updated item"), 404: err("Not found (or belongs to another restaurant)") },
    }),
    async (c) => c.json(await updateMenuItem(ctx(c), c.req.valid("param").id, c.req.valid("json")) as any, 200),
  );

  app.openapi(
    createRoute({ method: "get", path: "/customers", tags: ["customers"], security, responses: { 200: json(z.array(S.CustomerSchema), "Customers") } }),
    async (c) => c.json(await c.get("db").select().from(customers).where(eq(customers.restaurantId, c.get("restaurantId"))).orderBy(customers.name), 200),
  );

  // ---------- Quotes & orders ----------
  app.openapi(
    createRoute({
      method: "post", path: "/quotes", tags: ["orders"], security,
      request: { body: { content: { "application/json": { schema: S.QuoteRequestSchema } }, required: true } },
      responses: { 201: json(S.QuoteSchema, "Priced quote, valid for 15 minutes"), 404: err("Customer not found"), 422: err("ORDER_INELIGIBLE with blockers") },
    }),
    async (c) => c.json(await createQuote(ctx(c), c.req.valid("json")) as any, 201),
  );

  app.openapi(
    createRoute({
      method: "post", path: "/orders", tags: ["orders"], security,
      request: {
        headers: z.object({ "idempotency-key": z.string().min(8).max(128).openapi({ description: "Client-generated retry identity (e.g. a UUID)" }) }),
        body: { content: { "application/json": { schema: S.OrderSubmitSchema } }, required: true },
      },
      responses: {
        201: json(S.OrderSubmitResultSchema, "Order created"),
        200: json(S.OrderSubmitResultSchema, "Replay of a previous identical submission"),
        409: err("QUOTE_CHANGED | QUOTE_EXPIRED | QUOTE_ALREADY_USED | IDEMPOTENCY_KEY_REUSED"),
        422: err("ORDER_INELIGIBLE at submission time"),
      },
    }),
    async (c) => {
      const body = c.req.valid("json");
      const key = c.req.valid("header")["idempotency-key"];
      const res = await submitOrder(ctx(c), { ...body, idempotencyKey: key });
      return c.json(res as any, res.replayed ? 200 : 201);
    },
  );

  app.openapi(
    createRoute({
      method: "get", path: "/orders", tags: ["orders"], security,
      request: {
        query: z.object({
          status: z.enum(["pending", "accepted", "ready", "completed", "rejected", "cancelled"]).optional(),
          limit: z.coerce.number().int().min(1).max(200).optional(),
        }),
      },
      responses: { 200: json(z.array(S.OrderSummarySchema), "Order history, newest first") },
    }),
    async (c) => {
      const q = c.req.valid("query");
      return c.json(await listOrders(c.get("db"), c.get("restaurantId"), { status: q.status as OrderStatus | undefined, limit: q.limit }) as any, 200);
    },
  );

  const OrderIdParam = z.object({ id: z.string().uuid() });
  app.openapi(
    createRoute({
      method: "get", path: "/orders/{id}", tags: ["orders"], security,
      request: { params: OrderIdParam },
      responses: { 200: json(S.OrderDetailSchema, "Order with items and history"), 404: err("Not found (or belongs to another restaurant)") },
    }),
    async (c) => c.json(await getOrder(c.get("db"), c.get("restaurantId"), c.req.valid("param").id) as any, 200),
  );

  app.openapi(
    createRoute({
      method: "post", path: "/orders/{id}/actions", tags: ["orders"], security,
      request: { params: OrderIdParam, body: { content: { "application/json": { schema: S.OrderActionRequestSchema } }, required: true } },
      responses: {
        200: json(S.OrderDetailSchema, "Updated order"),
        404: err("Not found"),
        409: err("INVALID_TRANSITION | VERSION_CONFLICT"),
      },
    }),
    async (c) => {
      const body = c.req.valid("json");
      return c.json(await applyOrderAction(ctx(c), { orderId: c.req.valid("param").id, action: body.action as OrderAction, expectedVersion: body.expectedVersion, reason: body.reason }) as any, 200);
    },
  );

  // ---------- Assistant ----------
  app.openapi(
    createRoute({
      method: "post", path: "/assistant/chat", tags: ["assistant"], security,
      request: { body: { content: { "application/json": { schema: S.ChatRequestSchema } }, required: true } },
      responses: { 200: json(S.ChatResultSchema, "Assistant reply, full tool trace, and any proposals awaiting confirmation"), 503: err("No model configured") },
    }),
    async (c) => {
      const model = deps.getModel(c);
      if (!model) {
        return c.json({ error: { code: "MODEL_NOT_CONFIGURED", message: "Set LLM_PROVIDER and an API key", details: null } }, 503);
      }
      const { messages } = c.req.valid("json");
      return c.json(await runAssistant({ db: c.get("db"), clock: deps.clock, restaurantId: c.get("restaurantId"), model, messages }) as any, 200);
    },
  );

  app.openapi(
    createRoute({ method: "get", path: "/assistant/operations", tags: ["assistant"], security, responses: { 200: json(z.array(S.OperationSchema), "Recent proposals and their outcomes") } }),
    async (c) => c.json(await listOperations(c.get("db"), c.get("restaurantId")) as any, 200),
  );

  const OpParam = z.object({ id: z.string().uuid() });
  app.openapi(
    createRoute({
      method: "post", path: "/assistant/operations/{id}/confirm", tags: ["assistant"], security,
      description: "Operator confirmation. The only way an assistant proposal is ever executed.",
      request: { params: OpParam },
      responses: { 200: json(S.OperationOutcomeSchema, "executed, failed (with reason) or expired"), 404: err("Not found"), 409: err("OPERATION_NOT_PENDING") },
    }),
    async (c) => c.json(await confirmOperation(ctx(c), c.req.valid("param").id) as any, 200),
  );

  app.openapi(
    createRoute({
      method: "post", path: "/assistant/operations/{id}/decline", tags: ["assistant"], security,
      request: { params: OpParam },
      responses: { 200: json(S.OperationSchema, "Declined"), 404: err("Not found"), 409: err("OPERATION_NOT_PENDING") },
    }),
    async (c) => c.json(await declineOperation(ctx(c), c.req.valid("param").id) as any, 200),
  );

  app.openapi(
    createRoute({
      method: "get", path: "/assistant/runs/{id}", tags: ["assistant"], security,
      request: { params: OpParam },
      responses: { 200: json(z.object({}).passthrough(), "Stored run trace"), 404: err("Not found") },
    }),
    async (c) => {
      const [run] = await c.get("db").select().from(agentRuns)
        .where(and(eq(agentRuns.id, c.req.valid("param").id), eq(agentRuns.restaurantId, c.get("restaurantId"))));
      if (!run) throw notFound("Run");
      return c.json(run as any, 200);
    },
  );

  app.openAPIRegistry.registerComponent("securitySchemes", "bearerAuth", { type: "http", scheme: "bearer" });
  app.doc31("/openapi.json", {
    openapi: "3.1.0",
    info: { title: "Odyssey ordering API", version: "1.0.0", description: "Restaurant ordering backend and AI operations assistant. All routes are scoped to the restaurant bound to the bearer token." },
  });

  return app;
}
