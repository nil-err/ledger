import { describe, expect, it } from "vitest";
import {
  assertValidCalendarDate,
  assertValidIanaTimeZone,
  FakeClock,
  formatDateInTimeZone,
  isValidCalendarDate,
  isValidIanaTimeZone,
  normalizeUtcTimestamp,
} from "../src/platform/clock";

describe("ClockPort, timezone dates, and strict Gregorian validation", () => {
  it("computes local calendar dates across midnight boundaries differently from UTC", () => {
    // 2026-06-15 16:30 UTC is already 2026-06-16 00:30 in Asia/Shanghai (UTC+8)
    const clock = new FakeClock("2026-06-15T16:30:00.000Z");
    expect(clock.nowIso()).toBe("2026-06-15T16:30:00.000Z");
    expect(clock.todayInTimeZone("UTC")).toBe("2026-06-15");
    expect(clock.todayInTimeZone("Asia/Shanghai")).toBe("2026-06-16");
    expect(clock.todayInTimeZone("America/Los_Angeles")).toBe("2026-06-15");

    // New Year boundary: 2026-01-01 02:00 UTC is still 2025-12-31 in America/New_York (UTC-5)
    clock.set("2026-01-01T02:00:00.000Z");
    expect(clock.todayInTimeZone("Asia/Shanghai")).toBe("2026-01-01");
    expect(clock.todayInTimeZone("America/New_York")).toBe("2025-12-31");

    // Advance across midnight in America/New_York (02:00Z + 3h = 05:00Z -> 00:00 EST)
    clock.advanceByMinutes(180);
    expect(clock.nowIso()).toBe("2026-01-01T05:00:00.000Z");
    expect(clock.todayInTimeZone("America/New_York")).toBe("2026-01-01");

    // DST transition day in America/New_York (2026-03-08): 04:30Z is 23:30 EST on 2026-03-07,
    // advancing 1 hour to 05:30Z crosses into 2026-03-08
    clock.set("2026-03-08T04:30:00.000Z");
    expect(clock.todayInTimeZone("America/New_York")).toBe("2026-03-07");
    clock.advanceBySeconds(3600);
    expect(clock.todayInTimeZone("America/New_York")).toBe("2026-03-08");
  });

  it("validates Gregorian calendar dates strictly including leap years", () => {
    for (const valid of ["2026-01-01", "2026-02-28", "2024-02-29", "2000-02-29", "2026-12-31"]) {
      expect(isValidCalendarDate(valid)).toBe(true);
      expect(assertValidCalendarDate(valid)).toBe(valid);
    }

    for (const invalid of [
      "2026-02-30",
      "2026-02-29",
      "1900-02-29",
      "2026-04-31",
      "2026-13-01",
      "2026-00-10",
      "2026-01-00",
      "2026-2-05",
      "2026/02/05",
      "not-a-date",
    ]) {
      expect(isValidCalendarDate(invalid)).toBe(false);
      expect(() => assertValidCalendarDate(invalid)).toThrow(RangeError);
    }
  });

  it("validates IANA timezones and normalizes timestamps to 24-char ms UTC ISO-8601", () => {
    expect(isValidIanaTimeZone("Asia/Shanghai")).toBe(true);
    expect(isValidIanaTimeZone("UTC")).toBe(true);
    expect(assertValidIanaTimeZone("America/Los_Angeles")).toBe("America/Los_Angeles");

    for (const badTz of ["", " Asia/Shanghai", "Mars/Olympus", "Invalid/Zone", "+08:00", "UTC+8"]) {
      expect(isValidIanaTimeZone(badTz)).toBe(false);
      expect(() => assertValidIanaTimeZone(badTz)).toThrow(RangeError);
      expect(() => formatDateInTimeZone("2026-06-15T00:00:00.000Z", badTz)).toThrow(RangeError);
    }

    const normalized = normalizeUtcTimestamp("2026-06-16T00:30:00+08:00");
    expect(normalized).toBe("2026-06-15T16:30:00.000Z");
    expect(normalized).toHaveLength(24);
    expect(() => normalizeUtcTimestamp("not-a-timestamp")).toThrow(RangeError);
  });
});
