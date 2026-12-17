import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { menuItems, orderEvents, orderItems, orders, restaurantSettings } from "../src/db/schema";
import { BISTRO, BISTRO_MONDAY, RAMEN, RAMEN_AFTER_MIDNIGHT, SEED, setupTestApp } from "./helpers";

const t = setupTestApp();
const B = SEED.bistro;
const R = SEED.ramen;

const quoteBody = (over: Record<string, unknown> = {}) => ({
  customerId: B.customers.camille,
  fulfillmentType: "pickup",
  lines: [{ menuItemId: B.items.croque, quantity: 2 }],
  ...over,
});

async function quote(token: string = BISTRO, body: Record<string, unknown> = quoteBody()) {
  const res = await t.call(token, "POST", "/quotes", body);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
}

const submit = (quoteId: string, key: string, notes?: string, token: string = BISTRO) =>
  t.call(token, "POST", "/orders", { quoteId, ...(notes !== undefined ? { notes } : {}) }, { "Idempotency-Key": key });

const blockerCodes = (res: { body: any }) => res.body.error.details.blockers.map((b: { code: string }) => b.code);

describe("quotes and pricing", () => {
  it("prices server-side in cents; the delivery fee applies only to delivery", async () => {
    const pickup = await quote();
    expect(pickup).toMatchObject({ subtotalCents: 2500, deliveryFeeCents: 0, totalCents: 2500 });
    const delivery = await quote(BISTRO, quoteBody({ fulfillmentType: "delivery", deliveryAddress: "1 rue X" }));
    expect(delivery).toMatchObject({ subtotalCents: 2500, deliveryFeeCents: 250, totalCents: 2750 });
    // earliest fulfillment = now + 20 min prep
    expect(new Date(pickup.fulfillmentAt).toISOString()).toBe("2026-12-16T11:20:00.000Z");
  });

  it("ignores client-supplied prices", async () => {
    const res = await t.call(BISTRO, "POST", "/quotes", quoteBody({ totalCents: 1, lines: [{ menuItemId: B.items.croque, quantity: 1, priceCents: 1 }] }));
    expect(res.status).toBe(201);
    expect(res.body.totalCents).toBe(1250);
  });
});

describe("eligibility rejections", () => {
  it("rejects when ordering is disabled, but existing orders stay manageable", async () => {
    await t.db.update(restaurantSettings).set({ acceptingOrders: false }).where(eq(restaurantSettings.restaurantId, B.id));
    const res = await t.call(BISTRO, "POST", "/quotes", quoteBody());
    expect(res.status).toBe(422);
    expect(blockerCodes(res)).toEqual(["ACCEPTING_ORDERS_DISABLED"]);

    const act = await t.call(BISTRO, "POST", `/orders/${B.orders.pending}/actions`, { action: "accept", expectedVersion: 1 });
    expect(act.status).toBe(200);
    expect(act.body.status).toBe("accepted");
  });

  it("rejects when closed at the earliest fulfillment time", async () => {
    t.clock.set(BISTRO_MONDAY);
    const res = await t.call(BISTRO, "POST", "/quotes", quoteBody());
    expect(res.status).toBe(422);
    expect(blockerCodes(res)).toEqual(["CLOSED_AT_FULFILLMENT_TIME"]);
  });

  it("accepts orders after midnight inside the previous day's window", async () => {
    t.clock.set(RAMEN_AFTER_MIDNIGHT);
    const q = await quote(RAMEN, { customerId: R.customers.jordan, fulfillmentType: "pickup", lines: [{ menuItemId: R.items.tonkotsu, quantity: 1 }] });
    expect(q.totalCents).toBe(1600);
  });

  it("rejects unavailable items, items from another restaurant, and disabled fulfillment types", async () => {
    const unavailable = await t.call(BISTRO, "POST", "/quotes", quoteBody({ lines: [{ menuItemId: B.items.bouillabaisse, quantity: 1 }] }));
    expect(blockerCodes(unavailable)).toEqual(["ITEM_UNAVAILABLE"]);
    const foreign = await t.call(BISTRO, "POST", "/quotes", quoteBody({ lines: [{ menuItemId: R.items.tonkotsu, quantity: 1 }] }));
    expect(blockerCodes(foreign)).toEqual(["UNKNOWN_ITEM"]);
    t.clock.set(RAMEN_AFTER_MIDNIGHT);
    const noDelivery = await t.call(RAMEN, "POST", "/quotes", {
      customerId: R.customers.jordan, fulfillmentType: "delivery", deliveryAddress: "x", lines: [{ menuItemId: R.items.tonkotsu, quantity: 2 }],
    });
    expect(blockerCodes(noDelivery)).toContain("FULFILLMENT_TYPE_DISABLED");
  });

  it("rejects pickup and delivery below their own minimums", async () => {
    t.clock.set(RAMEN_AFTER_MIDNIGHT);
    const res = await t.call(RAMEN, "POST", "/quotes", {
      customerId: R.customers.jordan, fulfillmentType: "pickup", lines: [{ menuItemId: R.items.gyoza, quantity: 1 }],
    });
    expect(res.status).toBe(422);
    expect(res.body.error.details.blockers).toEqual([expect.objectContaining({ code: "BELOW_MINIMUM_SUBTOTAL", minimumCents: 1000, subtotalCents: 800 })]);
    // Bistro: pickup has no minimum, delivery needs €15.
    t.clock.set("2026-12-16T11:00:00Z");
    const del = await t.call(BISTRO, "POST", "/quotes", quoteBody({ fulfillmentType: "delivery", deliveryAddress: "x", lines: [{ menuItemId: B.items.brulee, quantity: 1 }] }));
    expect(blockerCodes(del)).toEqual(["BELOW_MINIMUM_SUBTOTAL"]);
  });

  it("rejects invalid quantities at the API boundary", async () => {
    for (const quantity of [0, -1, 1.5, 51]) {
      const res = await t.call(BISTRO, "POST", "/quotes", quoteBody({ lines: [{ menuItemId: B.items.croque, quantity }] }));
      expect(res.status, `quantity ${quantity}`).toBe(400);
      expect(res.body.error.code).toBe("VALIDATION_FAILED");
    }
  });
});

describe("submission revalidates current rules", () => {
  it("requires review when a menu price changed after the quote", async () => {
    const q = await quote();
    await t.db.update(menuItems).set({ priceCents: 1400 }).where(eq(menuItems.id, B.items.croque));
    const res = await submit(q.id, "key-price-change-1");
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("QUOTE_CHANGED");
    expect(res.body.error.details).toMatchObject({ quoted: { totalCents: 2500 }, current: { totalCents: 2800 } });
    expect(await t.db.select().from(orders).where(eq(orders.quoteId, q.id))).toHaveLength(0);
  });

  it("requires review when the price is changed through the menu API", async () => {
    const q = await quote();
    const edit = await t.call(BISTRO, "PATCH", `/menu/${B.items.croque}`, { priceCents: 1300 });
    expect(edit.status).toBe(200);
    const res = await submit(q.id, "key-menu-api-1");
    expect(res.body.error.code).toBe("QUOTE_CHANGED");
    // Re-quote, review the new price, submit: succeeds.
    const fresh = await quote();
    expect(fresh.totalCents).toBe(2600);
    expect((await submit(fresh.id, "key-menu-api-2")).status).toBe(201);
    // Another restaurant cannot edit this menu.
    expect((await t.call(RAMEN, "PATCH", `/menu/${B.items.croque}`, { priceCents: 1 })).status).toBe(404);
  });

  it("requires review when the delivery fee changed after the quote", async () => {
    const q = await quote(BISTRO, quoteBody({ fulfillmentType: "delivery", deliveryAddress: "1 rue X" }));
    await t.db.update(restaurantSettings).set({ deliveryFeeCents: 400 }).where(eq(restaurantSettings.restaurantId, B.id));
    const res = await submit(q.id, "key-fee-change-1");
    expect(res.body.error.code).toBe("QUOTE_CHANGED");
  });

  it("enforces current settings and availability at submission", async () => {
    const q = await quote();
    await t.db.update(menuItems).set({ available: false }).where(eq(menuItems.id, B.items.croque));
    const res = await submit(q.id, "key-unavailable-1");
    expect(res.status).toBe(422);
    expect(blockerCodes(res)).toEqual(["ITEM_UNAVAILABLE"]);

    const q2 = await quote(BISTRO, quoteBody({ lines: [{ menuItemId: B.items.steak, quantity: 1 }] }));
    t.clock.advanceMinutes(16); // quotes are valid for 15 minutes
    const late = await submit(q2.id, "key-expired-1");
    expect(late.body.error.code).toBe("QUOTE_EXPIRED");
  });

  it("rejects a quote whose fulfillment would now fall outside opening hours", async () => {
    t.clock.set("2026-12-16T21:05:00Z"); // 22:05 Paris → 22:25 fulfillment, open
    const q = await quote();
    t.clock.advanceMinutes(10); // 22:15 → 22:35, closed
    const res = await submit(q.id, "key-closed-now-2");
    expect(res.status).toBe(422);
    expect(blockerCodes(res)).toEqual(["CLOSED_AT_FULFILLMENT_TIME"]);
  });
});

describe("idempotent submission", () => {
  it("returns the same single order for a retried submission", async () => {
    const q = await quote();
    const first = await submit(q.id, "retry-key-0001", "ring bell");
    const second = await submit(q.id, "retry-key-0001", "ring bell");
    expect(first.status).toBe(201);
    expect(second.status).toBe(200);
    expect(second.body.replayed).toBe(true);
    expect(second.body.order.id).toBe(first.body.order.id);
    expect(await t.db.select().from(orders).where(eq(orders.quoteId, q.id))).toHaveLength(1);
    expect(await t.db.select().from(orderEvents).where(eq(orderEvents.orderId, first.body.order.id))).toHaveLength(1);
  });

  it("produces one order when identical retries race", async () => {
    const q = await quote();
    const results = await Promise.all(Array.from({ length: 6 }, () => submit(q.id, "race-key-0001")));
    expect(results.map((r) => r.status).sort()).toEqual([200, 200, 200, 200, 200, 201]);
    expect(new Set(results.map((r) => r.body.order.id)).size).toBe(1);
    expect(await t.db.select().from(orders).where(eq(orders.quoteId, q.id))).toHaveLength(1);
  });

  it("returns a clear conflict when a key is reused for different input", async () => {
    const q = await quote();
    await submit(q.id, "reuse-key-0001", "first");
    const res = await submit(q.id, "reuse-key-0001", "different notes");
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("IDEMPOTENCY_KEY_REUSED");
  });

  it("never turns one quote into two orders, even with different keys", async () => {
    const q = await quote();
    await submit(q.id, "quote-key-0001");
    const res = await submit(q.id, "quote-key-0002");
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("QUOTE_ALREADY_USED");
  });
});

describe("orders, snapshots and lifecycle", () => {
  it("starts pending without auto-accept and accepted with it", async () => {
    const b = await submit((await quote()).id, "auto-key-bistro");
    expect(b.body.order.status).toBe("pending");
    t.clock.set(RAMEN_AFTER_MIDNIGHT);
    const rq = await quote(RAMEN, { customerId: R.customers.jordan, fulfillmentType: "pickup", lines: [{ menuItemId: R.items.miso, quantity: 1 }] });
    const r = await submit(rq.id, "auto-key-ramen", undefined, RAMEN);
    expect(r.body.order.status).toBe("accepted");
    expect(r.body.order.history).toEqual([expect.objectContaining({ action: "create", fromStatus: null, toStatus: "accepted" })]);
  });

  it("snapshots names and prices so menu edits do not rewrite history", async () => {
    const created = await submit((await quote()).id, "snapshot-key-1");
    await t.db.update(menuItems).set({ name: "Croque (new recipe)", priceCents: 9999 }).where(eq(menuItems.id, B.items.croque));
    const order = await t.call(BISTRO, "GET", `/orders/${created.body.order.id}`);
    expect(order.body.items).toEqual([expect.objectContaining({ nameSnapshot: "Croque Monsieur", unitPriceCents: 1250, quantity: 2 })]);
    expect(order.body.totalCents).toBe(2500);
    // Seeded history was priced at €11.50 before the current €12.50.
    const [old] = await t.db.select().from(orderItems).where(eq(orderItems.orderId, B.orders.completed));
    expect(old!.unitPriceCents).toBe(1150);
  });

  it("applies valid actions, records history, and refuses invalid or terminal transitions", async () => {
    const id = B.orders.pending;
    const accept = await t.call(BISTRO, "POST", `/orders/${id}/actions`, { action: "accept", expectedVersion: 1 });
    expect(accept.body).toMatchObject({ status: "accepted", version: 2, allowedActions: ["mark_ready", "cancel"] });

    const bad = await t.call(BISTRO, "POST", `/orders/${id}/actions`, { action: "complete", expectedVersion: 2 });
    expect(bad.status).toBe(409);
    expect(bad.body.error).toMatchObject({ code: "INVALID_TRANSITION", details: { allowedActions: ["mark_ready", "cancel"] } });

    await t.call(BISTRO, "POST", `/orders/${id}/actions`, { action: "cancel", expectedVersion: 2, reason: "Out of stock" });
    const terminal = await t.call(BISTRO, "POST", `/orders/${id}/actions`, { action: "accept", expectedVersion: 3 });
    expect(terminal.body.error.code).toBe("INVALID_TRANSITION");

    const detail = await t.call(BISTRO, "GET", `/orders/${id}`);
    expect(detail.body.history.map((h: any) => `${h.fromStatus ?? "∅"}>${h.toStatus}`)).toEqual(["∅>pending", "pending>accepted", "accepted>cancelled"]);
    expect(detail.body.history[2]).toMatchObject({ reason: "Out of stock", actor: "operator:Bistro manager" });
  });

  it("does not let clients assign arbitrary statuses", async () => {
    const res = await t.call(BISTRO, "POST", `/orders/${B.orders.pending}/actions`, { action: "completed", expectedVersion: 1 });
    expect(res.status).toBe(400);
    const [row] = await t.db.select().from(orders).where(eq(orders.id, B.orders.pending));
    expect(row!.status).toBe("pending");
  });
});

describe("settings updates", () => {
  it("applies a valid partial update and bumps the version", async () => {
    const res = await t.call(BISTRO, "PATCH", "/settings", { expectedVersion: 1, changes: { deliveryFeeCents: 350, prepTimeMinutes: 25 } });
    expect(res.status).toBe(200);
    expect(res.body.version).toBe(2);
    expect([...res.body.changed].sort()).toEqual(["deliveryFeeCents", "prepTimeMinutes"]);
    expect(res.body.settings).toMatchObject({ deliveryFeeCents: 350, prepTimeMinutes: 25, deliveryMinSubtotalCents: 1500 });
  });

  it("preserves the previous valid configuration when an update is invalid", async () => {
    const before = await t.call(BISTRO, "GET", "/settings");
    for (const changes of [{ timezone: "Not/AZone" }, { deliveryFeeCents: -1 }, { weeklyHours: { mon: null } }, { autoAccept: "yes" }, { madeUp: 1 }]) {
      const res = await t.call(BISTRO, "PATCH", "/settings", { expectedVersion: 1, changes });
      expect([400, 422], JSON.stringify(changes)).toContain(res.status);
    }
    const after = await t.call(BISTRO, "GET", "/settings");
    expect(after.body).toEqual(before.body);
  });
});

describe("restaurant isolation", () => {
  it("requires a known bearer token", async () => {
    expect((await t.call(null, "GET", "/orders")).status).toBe(401);
    expect((await t.call("not-a-token", "GET", "/orders")).status).toBe(401);
  });

  it("never reads or mutates another restaurant's data, whatever ids the client sends", async () => {
    expect((await t.call(BISTRO, "GET", `/orders/${R.orders.accepted}`)).status).toBe(404);
    const act = await t.call(BISTRO, "POST", `/orders/${R.orders.accepted}/actions`, { action: "cancel", expectedVersion: 1 });
    expect(act.status).toBe(404);
    const [ramenOrder] = await t.db.select().from(orders).where(eq(orders.id, R.orders.accepted));
    expect(ramenOrder!.status).toBe("accepted");

    const q = await t.call(BISTRO, "POST", "/quotes", quoteBody({ customerId: R.customers.jordan }));
    expect(q.status).toBe(404);

    const list = await t.call(BISTRO, "GET", "/orders");
    expect(list.body.every((o: any) => Object.values(B.orders).includes(o.id))).toBe(true);

    await t.call(BISTRO, "PATCH", "/settings", { expectedVersion: 1, changes: { deliveryFeeCents: 999 } });
    expect((await t.call(RAMEN, "GET", "/settings")).body.settings.deliveryFeeCents).toBe(399);

    const ramenQuote = await quote(BISTRO);
    const crossSubmit = await submit(ramenQuote.id, "cross-key-0001", undefined, RAMEN);
    expect(crossSubmit.status).toBe(404);
  });
});
