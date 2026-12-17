import type { DayKey, WeeklyHours } from "../db/schema";

export const DAY_KEYS: DayKey[] = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const WEEKDAY_TO_KEY: Record<string, DayKey> = {
  Sun: "sun", Mon: "mon", Tue: "tue", Wed: "wed", Thu: "thu", Fri: "fri", Sat: "sat",
};

export const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

export function toMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number);
  return h! * 60 + m!;
}

export function isValidTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Wall-clock day and minute-of-day of `instant` in `timezone`. */
export function localParts(instant: Date, timezone: string): { day: DayKey; minute: number; label: string } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(instant);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  const day = WEEKDAY_TO_KEY[get("weekday")];
  if (!day) throw new Error(`Could not resolve weekday for ${timezone}`);
  const hour = Number(get("hour"));
  const minute = Number(get("minute"));
  return { day, minute: hour * 60 + minute, label: `${get("weekday")} ${get("hour")}:${get("minute")}` };
}

function previousDay(day: DayKey): DayKey {
  const i = DAY_KEYS.indexOf(day);
  return DAY_KEYS[(i + 6) % 7]!;
}

/**
 * True when `instant` falls inside an opening window.
 *
 * One window per day. A window whose close is at or before its open crosses
 * midnight: e.g. Fri 18:00–02:00 covers Fri 18:00–23:59 and Sat 00:00–01:59.
 * Windows are half-open: [open, close).
 */
export function isOpenAt(hours: WeeklyHours, timezone: string, instant: Date): boolean {
  const { day, minute } = localParts(instant, timezone);

  const today = hours[day];
  if (today) {
    const open = toMinutes(today.open);
    const close = toMinutes(today.close);
    if (close > open ? minute >= open && minute < close : minute >= open) return true;
  }

  const yesterday = hours[previousDay(day)];
  if (yesterday) {
    const open = toMinutes(yesterday.open);
    const close = toMinutes(yesterday.close);
    if (close <= open && minute < close) return true;
  }
  return false;
}
