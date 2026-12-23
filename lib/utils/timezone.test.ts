import { describe, it, expect } from "vitest";
import { toNYDateString, isToday_NY, TIMEZONE_NY } from "./timezone";

describe("toNYDateString", () => {
  it("formats a date to YYYY-MM-DD in America/New_York timezone", () => {
    // 7am UTC on Dec 23 is 2am EST on Dec 23
    const date = new Date("2026-12-23T07:00:00Z");
    const result = toNYDateString(date);
    expect(result).toBe("2026-12-23");
  });

  it("handles dates near midnight correctly", () => {
    // 4am UTC on Dec 23 is 11pm EST on Dec 22 (before midnight)
    const lateNightUtc = new Date("2026-12-23T04:00:00Z");
    const result = toNYDateString(lateNightUtc);
    expect(result).toBe("2026-12-22"); // Should be Dec 22 in NY
  });

  it("handles dates after midnight EST correctly", () => {
    // 6am UTC on Dec 23 is 1am EST on Dec 23 (after midnight)
    const earlyMorningUtc = new Date("2026-12-23T06:00:00Z");
    const result = toNYDateString(earlyMorningUtc);
    expect(result).toBe("2026-12-23");
  });

  it("handles DST transitions (summer time)", () => {
    // During EDT (UTC-4), 3am UTC is 11pm previous day
    const summerDate = new Date("2026-07-15T03:00:00Z");
    const result = toNYDateString(summerDate);
    expect(result).toBe("2026-07-14"); // Should be July 14 in NY (EDT)
  });
});

describe("isToday_NY", () => {
  it("returns true when date is today in NY timezone", () => {
    const now = new Date("2026-12-23T15:00:00Z"); // 10am EST
    const wakeTime = new Date("2026-12-23T12:00:00Z"); // 7am EST
    expect(isToday_NY(wakeTime, now)).toBe(true);
  });

  it("returns false when date is yesterday in NY timezone", () => {
    const now = new Date("2026-12-24T15:00:00Z"); // Dec 24
    const wakeTime = new Date("2026-12-23T12:00:00Z"); // Dec 23
    expect(isToday_NY(wakeTime, now)).toBe(false);
  });

  it("handles timezone edge cases around midnight", () => {
    // 4am UTC Dec 23 is 11pm EST Dec 22
    // 6am UTC Dec 23 is 1am EST Dec 23
    const lateNight = new Date("2026-12-23T04:00:00Z"); // 11pm EST Dec 22
    const earlyMorning = new Date("2026-12-23T06:00:00Z"); // 1am EST Dec 23
    
    expect(isToday_NY(lateNight, earlyMorning)).toBe(false);
    expect(isToday_NY(earlyMorning, lateNight)).toBe(false);
    expect(isToday_NY(earlyMorning, earlyMorning)).toBe(true);
  });
});

describe("TIMEZONE_NY constant", () => {
  it("is set to America/New_York", () => {
    expect(TIMEZONE_NY).toBe("America/New_York");
  });
});
