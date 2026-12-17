import { and, desc, eq } from "drizzle-orm";
import type { Db, Executor } from "../db/client";
import { agentOperations, type OperationPayload } from "../db/schema";
import { DomainError, notFound } from "../domain/errors";
import { nextStatus, type OrderAction } from "../domain/lifecycle";
import { formatEuros } from "../domain/ordering";
import { applySettingsPatch, type Settings } from "../domain/settings";
import type { Clock } from "../services/context";
import { applyOrderAction, getOrder } from "../services/orders";
import { getSettings, updateSettings } from "../services/settings";

/**
 * The assistant can only *propose* mutations. A proposal records exactly
 * what will change and the version of the target it was based on. Only the
 * operator's HTTP call (confirmOperation) executes it — there is no tool for
 * that, so the model cannot approve its own actions.
 */

export const OPERATION_TTL_MINUTES = 30;

type OpCtx = { db: Executor; clock: Clock; restaurantId: string };

const CENTS_KEYS = new Set(["pickupMinSubtotalCents", "deliveryMinSubtotalCents", "deliveryFeeCents"]);
const show = (key: string, v: unknown) => (CENTS_KEYS.has(key) && typeof v === "number" ? formatEuros(v) : JSON.stringify(v));

export async function proposeSettingsChange(ctx: OpCtx, changes: unknown, runId: string | null) {
  const current = await getSettings(ctx.db, ctx.restaurantId);
  // Validate now so the operator is never asked to confirm something that cannot apply.
  const { next, changed } = applySettingsPatch(current.settings, changes);
  if (changed.length === 0) {
    throw new DomainError("INVALID_SETTINGS", "Proposed values equal the current settings; nothing to change");
  }
  const onlyChanged = Object.fromEntries(changed.map((k) => [k, next[k]])) as Partial<Settings>;
  const diff = changed.map((k) => ({ field: k, from: show(k, current.settings[k]), to: show(k, next[k]) }));
  const summary = `Update settings: ${diff.map((d) => `${d.field} ${d.from} → ${d.to}`).join("; ")}`;
  const op = await insertOp(ctx, runId, { kind: "update_settings", changes: onlyChanged }, current.version, summary);
  return { ...op, diff };
}

export async function proposeOrderAction(
  ctx: OpCtx,
  input: { orderId: string; action: OrderAction; reason?: string },
  runId: string | null,
) {
  const order = await getOrder(ctx.db, ctx.restaurantId, input.orderId);
  const to = nextStatus(order.status, input.action); // throws INVALID_TRANSITION
  const summary = `${input.action} order ${order.id.slice(-8)} (${order.customer?.name ?? "customer"}, ${formatEuros(order.totalCents)}): ${order.status} → ${to}${input.reason ? ` — reason: ${input.reason}` : ""}`;
  const op = await insertOp(
    ctx, runId,
    { kind: "order_action", orderId: order.id, action: input.action, reason: input.reason },
    order.version, summary,
  );
  return { ...op, diff: [{ field: "status", from: order.status, to }] };
}

async function insertOp(ctx: OpCtx, runId: string | null, payload: OperationPayload, targetVersion: number, summary: string) {
  const now = ctx.clock.now();
  const [op] = await ctx.db
    .insert(agentOperations)
    .values({
      id: crypto.randomUUID(),
      restaurantId: ctx.restaurantId,
      runId,
      payload,
      targetVersion,
      summary,
      status: "proposed",
      createdAt: now,
      expiresAt: new Date(now.getTime() + OPERATION_TTL_MINUTES * 60_000),
    })
    .returning();
  return {
    operationId: op!.id,
    status: op!.status,
    summary: op!.summary,
    requiresOperatorConfirmation: true as const,
  };
}

/**
 * Operator-only. Executes a proposal at most once, against the exact version
 * the proposal was based on. If the target changed in between, the
 * operation fails with VERSION_CONFLICT instead of applying stale intent.
 */
export async function confirmOperation(ctx: { db: Db; clock: Clock; restaurantId: string; operatorLabel: string }, operationId: string) {
  return ctx.db.transaction(async (tx) => {
    const now = ctx.clock.now();
    const [op] = await tx
      .select()
      .from(agentOperations)
      .where(and(eq(agentOperations.id, operationId), eq(agentOperations.restaurantId, ctx.restaurantId)))
      .for("update");
    if (!op) throw notFound("Operation");
    if (op.status !== "proposed") {
      throw new DomainError("OPERATION_NOT_PENDING", `Operation is already ${op.status}`, { status: op.status, result: op.result });
    }
    const decided = { decidedAt: now, decidedBy: `operator:${ctx.operatorLabel}` };
    if (now > op.expiresAt) {
      await tx.update(agentOperations).set({ status: "expired", ...decided }).where(eq(agentOperations.id, op.id));
      return { operation: { ...op, status: "expired" as const, ...decided }, outcome: "expired" as const };
    }

    const actor = `operator:${ctx.operatorLabel} via assistant-op:${op.id}`;
    try {
      // Savepoint: a failed mutation rolls back alone, and we still record the failure.
      const result = await tx.transaction(async (sp) => {
        const p = op.payload;
        if (p.kind === "update_settings") {
          return updateSettings({ db: sp, clock: ctx.clock, restaurantId: ctx.restaurantId }, p.changes, op.targetVersion);
        }
        return applyOrderAction(
          { db: sp, clock: ctx.clock, restaurantId: ctx.restaurantId, actor },
          { orderId: p.orderId, action: p.action as OrderAction, expectedVersion: op.targetVersion, reason: p.reason },
        );
      });
      const [updated] = await tx
        .update(agentOperations)
        .set({ status: "executed", result: result as unknown as Record<string, unknown>, ...decided })
        .where(eq(agentOperations.id, op.id))
        .returning();
      return { operation: updated!, outcome: "executed" as const };
    } catch (err) {
      if (!(err instanceof DomainError)) throw err;
      const [updated] = await tx
        .update(agentOperations)
        .set({ status: "failed", result: err.toJSON(), ...decided })
        .where(eq(agentOperations.id, op.id))
        .returning();
      return { operation: updated!, outcome: "failed" as const };
    }
  });
}

export async function declineOperation(ctx: { db: Db; clock: Clock; restaurantId: string; operatorLabel: string }, operationId: string) {
  const [op] = await ctx.db
    .update(agentOperations)
    .set({ status: "declined", decidedAt: ctx.clock.now(), decidedBy: `operator:${ctx.operatorLabel}` })
    .where(and(eq(agentOperations.id, operationId), eq(agentOperations.restaurantId, ctx.restaurantId), eq(agentOperations.status, "proposed")))
    .returning();
  if (op) return op;
  const [existing] = await ctx.db
    .select()
    .from(agentOperations)
    .where(and(eq(agentOperations.id, operationId), eq(agentOperations.restaurantId, ctx.restaurantId)));
  if (!existing) throw notFound("Operation");
  throw new DomainError("OPERATION_NOT_PENDING", `Operation is already ${existing.status}`, { status: existing.status });
}

export async function listOperations(db: Executor, restaurantId: string, limit = 50) {
  return db
    .select()
    .from(agentOperations)
    .where(eq(agentOperations.restaurantId, restaurantId))
    .orderBy(desc(agentOperations.createdAt))
    .limit(limit);
}
