export const DEFAULT_SPACE_TIMEZONE = "Asia/Shanghai";

/**
 * Canonical 24-character millisecond-precision UTC ISO-8601 timestamp (`YYYY-MM-DDTHH:MM:SS.sssZ`).
 */
export type UtcTimestamp = string;

/**
 * Validated Gregorian calendar date (`YYYY-MM-DD`).
 */
export type CalendarDate = string;

export interface ClockPort {
  now(): Date;
  nowMs(): number;
  nowIso(): UtcTimestamp;
  todayInTimeZone(timeZone?: string): CalendarDate;
}

const CALENDAR_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

export function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

export function daysInMonth(year: number, month: number): number {
  if (month < 1 || month > 12 || !Number.isInteger(month) || !Number.isInteger(year)) {
    return 0;
  }
  if (month === 2 && isLeapYear(year)) {
    return 29;
  }
  return DAYS_IN_MONTH[month - 1] ?? 0;
}

export function isValidCalendarDate(value: string): boolean {
  const match = CALENDAR_DATE_RE.exec(value);
  if (!match) {
    return false;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1 || month < 1 || month > 12) {
    return false;
  }
  const maxDay = daysInMonth(year, month);
  return day >= 1 && day <= maxDay;
}

export function assertValidCalendarDate(value: string, fieldName = "date"): CalendarDate {
  if (!isValidCalendarDate(value)) {
    throw new RangeError(`Invalid calendar date for ${fieldName}: "${value}"`);
  }
  return value;
}

export function isValidIanaTimeZone(timeZone: string): boolean {
  if (typeof timeZone !== "string" || timeZone.trim() !== timeZone || timeZone.length === 0 || /^[+-]/.test(timeZone)) {
    return false;
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

export function assertValidIanaTimeZone(timeZone: string): string {
  if (!isValidIanaTimeZone(timeZone)) {
    throw new RangeError(`Invalid IANA timeZone: "${timeZone}"`);
  }
  return timeZone;
}

export function normalizeUtcTimestamp(input: Date | number | string): UtcTimestamp {
  const date = input instanceof Date ? new Date(input.getTime()) : new Date(input);
  const ms = date.getTime();
  if (!Number.isFinite(ms)) {
    throw new RangeError(`Invalid timestamp: "${String(input)}"`);
  }
  const year = date.getUTCFullYear();
  if (year < 0 || year > 9999) {
    throw new RangeError(`Timestamp year out of 4-digit ISO-8601 range: ${year}`);
  }
  const iso = date.toISOString();
  if (iso.length !== 24 || !iso.endsWith("Z")) {
    throw new RangeError(`Unexpected normalized ISO-8601 timestamp: "${iso}"`);
  }
  return iso;
}

export function formatDateInTimeZone(
  instant: Date | number | string,
  timeZone: string = DEFAULT_SPACE_TIMEZONE,
): CalendarDate {
  assertValidIanaTimeZone(timeZone);
  const date = instant instanceof Date ? instant : new Date(instant);
  if (!Number.isFinite(date.getTime())) {
    throw new RangeError(`Invalid instant: "${String(instant)}"`);
  }

  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });

  const parts = formatter.formatToParts(date);
  const year = parts.find((part) => part.type === "year")?.value;
  const month = parts.find((part) => part.type === "month")?.value;
  const day = parts.find((part) => part.type === "day")?.value;

  if (!year || !month || !day) {
    throw new Error(`Failed to format date in timeZone "${timeZone}"`);
  }

  return assertValidCalendarDate(`${year.padStart(4, "0")}-${month}-${day}`, "formatted_date");
}

export class SystemClock implements ClockPort {
  now(): Date {
    return new Date();
  }

  nowMs(): number {
    return Date.now();
  }

  nowIso(): UtcTimestamp {
    return normalizeUtcTimestamp(this.nowMs());
  }

  todayInTimeZone(timeZone: string = DEFAULT_SPACE_TIMEZONE): CalendarDate {
    return formatDateInTimeZone(this.nowMs(), timeZone);
  }
}

export class FakeClock implements ClockPort {
  private currentMs: number;

  constructor(initial: Date | number | string = "2026-01-15T00:00:00.000Z") {
    this.currentMs = this.parseInstant(initial);
  }

  private parseInstant(value: Date | number | string): number {
    const iso = normalizeUtcTimestamp(value);
    return Date.parse(iso);
  }

  set(instant: Date | number | string): void {
    this.currentMs = this.parseInstant(instant);
  }

  advanceByMs(deltaMs: number): void {
    if (!Number.isFinite(deltaMs)) {
      throw new RangeError(`Invalid deltaMs: ${deltaMs}`);
    }
    this.currentMs = this.parseInstant(this.currentMs + deltaMs);
  }

  advanceBySeconds(seconds: number): void {
    this.advanceByMs(seconds * 1_000);
  }

  advanceByMinutes(minutes: number): void {
    this.advanceByMs(minutes * 60_000);
  }

  advanceByDays(days: number): void {
    this.advanceByMs(days * 86_400_000);
  }

  now(): Date {
    return new Date(this.currentMs);
  }

  nowMs(): number {
    return this.currentMs;
  }

  nowIso(): UtcTimestamp {
    return normalizeUtcTimestamp(this.currentMs);
  }

  todayInTimeZone(timeZone: string = DEFAULT_SPACE_TIMEZONE): CalendarDate {
    return formatDateInTimeZone(this.currentMs, timeZone);
  }
}
