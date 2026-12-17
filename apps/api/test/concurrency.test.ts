import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { orderEvents, orders, restaurantSettings } from "../src/db/schema";
import { BISTRO, SEED, setupTestApp } from "./helpers";

/**
 * Advanced challenge: concurrent updates. Every mutation states the version
 * it observed; a stale version is refused with the current state attached.
 */
const t = setupTestApp();
const B = SEED.bistro;

describe("concurrent settings updates", () => {
  it("rejects the second of two edits based on the same observed version", async () => {
    const a = await t.call(BISTRO, "PATCH", "/settings", { expectedVersion: 1, changes: { deliveryFeeCents: 300 } });
    const b = await t.call(BISTRO, "PATCH", "/settings", { expectedVersion: 1, changes: { deliveryMinSubtotalCents: 2000 } });
    expect(a.status).toBe(200);
    expect(b.status).toBe(409);
    expect(b.body.error).toMatchObject({ code: "VERSION_CONFLICT", details: { currentVersion: 2, current: { deliveryFeeCents: 300 } } });
    const [row] = await t.db.select().from(restaurantSettings).where(eq(restaurantSettings.restaurantId, B.id));
    expect(row).toMatchObject({ version: 2, deliveryFeeCents: 300, deliveryMinSubtotalCents: 1500 });
  });

  it("lets exactly one of many simultaneous edits win", async () => {
    const fees = [301, 302, 303, 304, 305];
    const results = await Promise.all(fees.map((fee) => t.call(BISTRO, "PATCH", "/settings", { expectedVersion: 1, changes: { deliveryFeeCents: fee } })));
    const winners = results.filter((r) => r.status === 200);
    expect(winners).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(4);
    const [row] = await t.db.select().from(restaurantSettings).where(eq(restaurantSettings.restaurantId, B.id));
    expect(row!.version).toBe(2);
    expect(row!.deliveryFeeCents).toBe(winners[0]!.body.settings.deliveryFeeCents);
  });

  it("recovers: the losing operator retries against the version in the conflict", async () => {
    await t.call(BISTRO, "PATCH", "/settings", { expectedVersion: 1, changes: { deliveryFeeCents: 300 } });
    const conflict = await t.call(BISTRO, "PATCH", "/settings", { expectedVersion: 1, changes: { prepTimeMinutes: 30 } });
    const retry = await t.call(BISTRO, "PATCH", "/settings", { expectedVersion: conflict.body.error.details.currentVersion, changes: { prepTimeMinutes: 30 } });
    expect(retry.status).toBe(200);
    expect(retry.body.settings).toMatchObject({ deliveryFeeCents: 300, prepTimeMinutes: 30 });
  });
});

describe("concurrent order actions", () => {
  it("does not let a cancel based on 'pending' silently apply after someone accepted", async () => {
    const id = B.orders.pending;
    const [accept, cancel] = await Promise.all([
      t.call(BISTRO, "POST", `/orders/${id}/actions`, { action: "accept", expectedVersion: 1 }),
      t.call(BISTRO, "POST", `/orders/${id}/actions`, { action: "cancel", expectedVersion: 1 }),
    ]);
    const statuses = [accept.status, cancel.status].sort();
    expect(statuses).toEqual([200, 409]);
    const loser = accept.status === 409 ? accept : cancel;
    expect(loser.body.error.code).toBe("VERSION_CONFLICT");
    expect(loser.body.error.details).toMatchObject({ currentVersion: 2 });

    const [row] = await t.db.select().from(orders).where(eq(orders.id, id));
    const events = await t.db.select().from(orderEvents).where(eq(orderEvents.orderId, id));
    expect(row!.version).toBe(2);
    expect(events).toHaveLength(2); // create + exactly one action
  });

  it("rejects a stale version even when the action would still be legal", async () => {
    const id = B.orders.pending;
    await t.call(BISTRO, "POST", `/orders/${id}/actions`, { action: "accept", expectedVersion: 1 });
    // cancel is legal from 'accepted', but this operator decided based on 'pending'.
    const stale = await t.call(BISTRO, "POST", `/orders/${id}/actions`, { action: "cancel", expectedVersion: 1 });
    expect(stale.status).toBe(409);
    expect(stale.body.error.details).toMatchObject({ currentStatus: "accepted", currentVersion: 2 });
  });
});
