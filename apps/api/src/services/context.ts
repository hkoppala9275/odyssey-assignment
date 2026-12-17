import type { Db } from "../db/client";

export interface Clock {
  now(): Date;
}

export const systemClock: Clock = { now: () => new Date() };

/** A test clock that only moves when told to. */
export function fixedClock(start: Date | string) {
  let t = new Date(start).getTime();
  return {
    now: () => new Date(t),
    set: (d: Date | string) => {
      t = new Date(d).getTime();
    },
    advanceMinutes: (m: number) => {
      t += m * 60_000;
    },
  };
}

/** Everything a service call needs. restaurantId always comes from the authenticated token. */
export type Ctx = {
  db: Db;
  clock: Clock;
  restaurantId: string;
  /** Who is acting, recorded in history, e.g. "operator:Bistro manager" or "assistant-op:<id>". */
  actor: string;
};

export async function sha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function isUniqueViolation(err: unknown): boolean {
  let e: unknown = err;
  for (let i = 0; i < 5 && e; i++) {
    if (typeof e === "object" && e !== null && "code" in e && (e as { code: unknown }).code === "23505") return true;
    e = (e as { cause?: unknown }).cause;
  }
  return false;
}
