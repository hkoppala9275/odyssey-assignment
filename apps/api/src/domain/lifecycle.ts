import { DomainError } from "./errors";

export type OrderStatus = "pending" | "accepted" | "ready" | "completed" | "rejected" | "cancelled";
export type OrderAction = "accept" | "reject" | "mark_ready" | "complete" | "cancel";
export const ORDER_ACTIONS: OrderAction[] = ["accept", "reject", "mark_ready", "complete", "cancel"];

/**
 * The only legal transitions. Clients send actions, never statuses.
 *
 *   pending  --accept-->     accepted --mark_ready--> ready --complete--> completed
 *   pending  --reject-->     rejected
 *   pending | accepted --cancel--> cancelled
 *
 * completed, rejected and cancelled are terminal. A ready order is already
 * prepared, so it can only be completed (deliberate policy, see ENGINEERING.md).
 */
const TRANSITIONS: Record<OrderStatus, Partial<Record<OrderAction, OrderStatus>>> = {
  pending: { accept: "accepted", reject: "rejected", cancel: "cancelled" },
  accepted: { mark_ready: "ready", cancel: "cancelled" },
  ready: { complete: "completed" },
  completed: {},
  rejected: {},
  cancelled: {},
};

export const TERMINAL: OrderStatus[] = ["completed", "rejected", "cancelled"];

export function allowedActions(status: OrderStatus): OrderAction[] {
  return Object.keys(TRANSITIONS[status]) as OrderAction[];
}

export function nextStatus(status: OrderStatus, action: OrderAction): OrderStatus {
  const to = TRANSITIONS[status][action];
  if (!to) {
    throw new DomainError("INVALID_TRANSITION", `Cannot ${action} an order that is ${status}`, {
      status,
      action,
      allowedActions: allowedActions(status),
    });
  }
  return to;
}
