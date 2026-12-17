import { createInsertSchema } from "drizzle-zod";
import { z } from "zod";
import { restaurantSettings, type WeeklyHours } from "../db/schema";
import { DomainError } from "./errors";
import { isValidTimezone, TIME_RE } from "./hours";

const MAX_CENTS = 1_000_000; // €10,000: generous ceiling to catch unit mistakes (euros vs cents).

const windowSchema = z
  .object({
    open: z.string().regex(TIME_RE, "use HH:MM (24h)"),
    close: z.string().regex(TIME_RE, "use HH:MM (24h)"),
  })
  .strict();

export const weeklyHoursSchema = z
  .object({
    mon: windowSchema.nullable(),
    tue: windowSchema.nullable(),
    wed: windowSchema.nullable(),
    thu: windowSchema.nullable(),
    fri: windowSchema.nullable(),
    sat: windowSchema.nullable(),
    sun: windowSchema.nullable(),
  })
  .strict() satisfies z.ZodType<WeeklyHours>;

const cents = (s: z.ZodNumber) => s.int().min(0).max(MAX_CENTS);

/**
 * The full, valid configuration. Derived from the Drizzle table so the
 * column set and types cannot drift from the database.
 */
export const settingsSchema = createInsertSchema(restaurantSettings, {
  timezone: (s) => s.refine(isValidTimezone, "unknown IANA timezone"),
  weeklyHours: weeklyHoursSchema,
  prepTimeMinutes: (s) => s.int().min(0).max(240),
  pickupMinSubtotalCents: cents,
  deliveryMinSubtotalCents: cents,
  deliveryFeeCents: cents,
})
  .pick({
    acceptingOrders: true,
    pickupEnabled: true,
    deliveryEnabled: true,
    timezone: true,
    weeklyHours: true,
    prepTimeMinutes: true,
    pickupMinSubtotalCents: true,
    deliveryMinSubtotalCents: true,
    deliveryFeeCents: true,
    autoAccept: true,
  })
  .strict();

export type Settings = z.infer<typeof settingsSchema>;
export const SETTINGS_KEYS = Object.keys(settingsSchema.shape) as (keyof Settings)[];

/** A patch may contain any subset of settings, but never unknown keys. */
export const settingsPatchSchema = settingsSchema.partial().strict();
export type SettingsPatch = z.infer<typeof settingsPatchSchema>;

/**
 * Merge a patch into the current configuration and validate the result as a
 * whole. Throws INVALID_SETTINGS without touching anything on failure, so the
 * previous valid configuration is always preserved.
 */
export function applySettingsPatch(current: Settings, patch: unknown): { next: Settings; changed: (keyof Settings)[] } {
  const parsedPatch = settingsPatchSchema.safeParse(patch);
  if (!parsedPatch.success) {
    throw new DomainError("INVALID_SETTINGS", "Settings update rejected; previous configuration kept", {
      issues: parsedPatch.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
    });
  }
  const keys = Object.keys(parsedPatch.data) as (keyof Settings)[];
  if (keys.length === 0) {
    throw new DomainError("INVALID_SETTINGS", "Settings update contains no changes");
  }
  const merged = settingsSchema.safeParse({ ...current, ...parsedPatch.data });
  if (!merged.success) {
    throw new DomainError("INVALID_SETTINGS", "Settings update rejected; previous configuration kept", {
      issues: merged.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
    });
  }
  const changed = keys.filter((k) => JSON.stringify(current[k]) !== JSON.stringify(merged.data[k]));
  return { next: merged.data, changed };
}

export function pickSettings(row: Settings & Record<string, unknown>): Settings {
  const out = {} as Record<string, unknown>;
  for (const k of SETTINGS_KEYS) out[k] = row[k];
  return out as Settings;
}
