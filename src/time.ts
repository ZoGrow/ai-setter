import { DateTime } from "luxon";
import type { Config } from "./config.js";

/** The contact's timezone if GHL has a valid one, else the business timezone. */
export function leadZone(cfg: Config, tz?: string | null): string {
  if (tz && DateTime.now().setZone(tz).isValid) return tz;
  return cfg.BUSINESS_TIMEZONE;
}

/** "Wed Dec 10, 3:00 PM CST" in the given zone. */
export function humanTime(iso: string, tz: string): string {
  return DateTime.fromISO(iso, { setZone: true }).setZone(tz).toFormat("ccc LLL d, h:mm a ZZZZ");
}

/** "Tuesday, December 9 2026, 11:59 PM CST" */
export function nowInZone(tz: string, ms = Date.now()): string {
  return DateTime.fromMillis(ms, { zone: tz }).toFormat("cccc, LLLL d yyyy, h:mm a ZZZZ");
}

/** Part of day for a timestamp in a zone. */
export function partOfDay(iso: string, tz: string): "morning" | "afternoon" | "evening" {
  const h = DateTime.fromISO(iso, { setZone: true }).setZone(tz).hour;
  return h < 12 ? "morning" : h < 17 ? "afternoon" : "evening";
}

/** YYYY-MM-DD of a timestamp in a zone. */
export function localDate(iso: string, tz: string): string {
  return DateTime.fromISO(iso, { setZone: true }).setZone(tz).toISODate()!;
}
