import { describe, expect, it } from "vitest";
import type { WeeklyHours } from "../src/db/schema";
import { isOpenAt } from "../src/domain/hours";
import { allowedActions, nextStatus } from "../src/domain/lifecycle";
import { evaluateOrder } from "../src/domain/ordering";
import { applySettingsPatch, type Settings } from "../src/domain/settings";

const closedWeek: WeeklyHours = { mon: null, tue: null, wed: null, thu: null, fri: null, sat: null, sun: null };

describe("opening hours", () => {
  const lateNight: WeeklyHours = { ...closedWeek, fri: { open: "18:00", close: "02:00" } };
  const tz = "America/New_York";

  it("is open inside a same-day window and closed at the close minute (half-open)", () => {
    const hours: WeeklyHours = { ...closedWeek, wed: { open: "11:00", close: "22:00" } };
    expect(isOpenAt(hours, tz, new Date("2026-12-16T16:00:00Z"))).toBe(true); // Wed 11:00 local
    expect(isOpenAt(hours, tz, new Date("2026-12-16T15:59:00Z"))).toBe(false); // 10:59
    expect(isOpenAt(hours, tz, new Date("2026-12-17T03:00:00Z"))).toBe(false); // 22:00 exactly
  });

  it("handles windows crossing midnight on both sides", () => {
    expect(isOpenAt(lateNight, tz, new Date("2026-12-18T23:30:00Z"))).toBe(true); // Fri 18:30
    expect(isOpenAt(lateNight, tz, new Date("2026-12-19T06:30:00Z"))).toBe(true); // Sat 01:30 (Friday's window)
    expect(isOpenAt(lateNight, tz, new Date("2026-12-19T07:00:00Z"))).toBe(false); // Sat 02:00
    expect(isOpenAt(lateNight, tz, new Date("2026-12-18T06:30:00Z"))).toBe(false); // Fri 01:30 (Thursday is closed)
  });

  it("evaluates in the restaurant's timezone, not UTC", () => {
    const hours: WeeklyHours = { ...closedWeek, wed: { open: "09:00", close: "10:00" } };
    const instant = new Date("2026-12-16T08:30:00Z"); // 09:30 in Paris, 03:30 in New York
    expect(isOpenAt(hours, "Europe/Paris", instant)).toBe(true);
    expect(isOpenAt(hours, "America/New_York", instant)).toBe(false);
  });
});

const baseSettings: Settings = {
  acceptingOrders: true, pickupEnabled: true, deliveryEnabled: true, timezone: "Europe/Paris",
  weeklyHours: { ...closedWeek, wed: { open: "08:00", close: "23:00" } }, prepTimeMinutes: 30,
  pickupMinSubtotalCents: 0, deliveryMinSubtotalCents: 2000, deliveryFeeCents: 300, autoAccept: false,
};
const menu = [
  { id: "a", name: "A", priceCents: 1050, available: true },
  { id: "b", name: "B", priceCents: 500, available: false },
];
const now = new Date("2026-12-16T12:00:00Z");

describe("order evaluation", () => {
  it("prices in integer cents and charges the fee only for delivery", () => {
    const pickup = evaluateOrder({ settings: baseSettings, menu, type: "pickup", lines: [{ menuItemId: "a", quantity: 3 }], now });
    expect(pickup).toMatchObject({ ok: true, subtotalCents: 3150, deliveryFeeCents: 0, totalCents: 3150 });
    const delivery = evaluateOrder({ settings: baseSettings, menu, type: "delivery", lines: [{ menuItemId: "a", quantity: 2 }], deliveryAddress: "x", now });
    expect(delivery).toMatchObject({ ok: true, subtotalCents: 2100, deliveryFeeCents: 300, totalCents: 2400 });
  });

  it("uses now + preparation time against opening hours", () => {
    const late = new Date("2026-12-16T21:45:00Z"); // 22:45 Paris + 30 min = 23:15 > close
    const ev = evaluateOrder({ settings: baseSettings, menu, type: "pickup", lines: [{ menuItemId: "a", quantity: 1 }], now: late });
    expect(ev.blockers.map((b) => b.code)).toEqual(["CLOSED_AT_FULFILLMENT_TIME"]);
  });

  it("reports every blocker, not just the first", () => {
    const settings = { ...baseSettings, acceptingOrders: false, deliveryEnabled: false };
    const ev = evaluateOrder({ settings, menu, type: "delivery", lines: [{ menuItemId: "b", quantity: 1 }, { menuItemId: "zzz", quantity: 1 }], now });
    expect(ev.blockers.map((b) => b.code).sort()).toEqual(
      ["ACCEPTING_ORDERS_DISABLED", "DELIVERY_ADDRESS_REQUIRED", "FULFILLMENT_TYPE_DISABLED", "ITEM_UNAVAILABLE", "UNKNOWN_ITEM"].sort(),
    );
  });

  it("enforces minimums per fulfillment type and merges duplicate lines", () => {
    const ev = evaluateOrder({ settings: baseSettings, menu, type: "delivery", lines: [{ menuItemId: "a", quantity: 1 }], deliveryAddress: "x", now });
    expect(ev.blockers).toEqual([expect.objectContaining({ code: "BELOW_MINIMUM_SUBTOTAL", minimumCents: 2000, subtotalCents: 1050 })]);
    const merged = evaluateOrder({ settings: baseSettings, menu, type: "pickup", lines: [{ menuItemId: "a", quantity: 30 }, { menuItemId: "a", quantity: 30 }], now });
    expect(merged.blockers.map((b) => b.code)).toEqual(["INVALID_QUANTITY"]);
  });
});

describe("lifecycle", () => {
  it("only allows defined transitions; terminal states allow nothing", () => {
    expect(nextStatus("pending", "accept")).toBe("accepted");
    expect(() => nextStatus("pending", "complete")).toThrow(/Cannot complete/);
    expect(() => nextStatus("ready", "cancel")).toThrow();
    for (const s of ["completed", "rejected", "cancelled"] as const) expect(allowedActions(s)).toEqual([]);
  });
});

describe("settings validation", () => {
  it("rejects invalid values and unknown keys without producing a config", () => {
    for (const bad of [
      { timezone: "Mars/Olympus" },
      { prepTimeMinutes: -5 },
      { deliveryFeeCents: 3.5 },
      { weeklyHours: { ...closedWeek, mon: { open: "25:00", close: "10:00" } } },
      { status: "open" },
      {},
    ]) {
      expect(() => applySettingsPatch(baseSettings, bad)).toThrow(expect.objectContaining({ code: "INVALID_SETTINGS" }));
    }
  });

  it("returns only fields whose values actually changed", () => {
    const { next, changed } = applySettingsPatch(baseSettings, { deliveryFeeCents: 350, pickupEnabled: true });
    expect(changed).toEqual(["deliveryFeeCents"]);
    expect(next).toEqual({ ...baseSettings, deliveryFeeCents: 350 });
  });
});
