import { formatInTimeZone, toZonedTime } from "date-fns-tz";

export const TIMEZONE_NY = "America/New_York";

/**
 * Convert a Date to its calendar date string in America/New_York timezone.
 * Returns "YYYY-MM-DD" format.
 */
export function toNYDateString(date: Date): string {
  return formatInTimeZone(date, TIMEZONE_NY, "yyyy-MM-dd");
}

/**
 * Check if a given date falls on today's calendar date in America/New_York timezone.
 */
export function isToday_NY(date: Date, now = new Date()): boolean {
  return toNYDateString(date) === toNYDateString(now);
}

/**
 * Get the current date/time converted to America/New_York timezone.
 */
export function nowInNY(): Date {
  return toZonedTime(new Date(), TIMEZONE_NY);
}
