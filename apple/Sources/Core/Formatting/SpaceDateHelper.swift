import Foundation

public enum DateRangePreset: String, CaseIterable, Identifiable, Sendable {
  case thisMonth
  case lastMonth
  case lastThreeMonths
  case custom

  public var id: String { rawValue }

  public var label: String {
    switch self {
    case .thisMonth: return "本月"
    case .lastMonth: return "上月"
    case .lastThreeMonths: return "近三月"
    case .custom: return "自定义"
    }
  }
}

public struct CalendarDateRange: Equatable, Hashable, Codable, Sendable {
  public let from: String
  public let to: String

  public init(from: String, to: String) {
    self.from = from
    self.to = to
  }
}

/// All calendar-date calculations strictly honor the Space's configured IANA timezone (never UTC).
public enum SpaceDateHelper: Sendable {
  public static func timeZone(for identifier: String) -> TimeZone {
    TimeZone(identifier: identifier) ?? TimeZone(identifier: "Asia/Shanghai") ?? .gmt
  }

  public static func calendar(for timezoneIdentifier: String) -> Calendar {
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = timeZone(for: timezoneIdentifier)
    return calendar
  }

  /// Returns `YYYY-MM-DD` for `date` in the given Space IANA timezone.
  public static func calendarDate(from date: Date, timezoneIdentifier: String) -> String {
    let cal = calendar(for: timezoneIdentifier)
    let comps = cal.dateComponents([.year, .month, .day], from: date)
    let year = comps.year ?? 1970
    let month = comps.month ?? 1
    let day = comps.day ?? 1
    return String(format: "%04d-%02d-%02d", year, month, day)
  }

  /// Returns a noon anchor `Date` representing "today" in the given Space IANA timezone,
  /// preventing cross-midnight shifts when paired with a `DatePicker` configured with the Space's
  /// `Calendar` and `TimeZone` (P1-9).
  public static func defaultPickerDate(now: Date = Date(), timezoneIdentifier: String) -> Date {
    let todayYMD = calendarDate(from: now, timezoneIdentifier: timezoneIdentifier)
    return date(fromCalendarDate: todayYMD, timezoneIdentifier: timezoneIdentifier) ?? now
  }

  /// Parses `YYYY-MM-DD` into noon in the given timezone for safe date arithmetic.
  public static func date(fromCalendarDate ymd: String, timezoneIdentifier: String) -> Date? {
    let parts = ymd.split(separator: "-")
    guard parts.count == 3,
          let year = Int(parts[0]),
          let month = Int(parts[1]),
          let day = Int(parts[2])
    else {
      return nil
    }
    var comps = DateComponents()
    comps.year = year
    comps.month = month
    comps.day = day
    comps.hour = 12
    return calendar(for: timezoneIdentifier).date(from: comps)
  }

  public static func range(
    for preset: DateRangePreset,
    now: Date = Date(),
    timezoneIdentifier: String
  ) -> CalendarDateRange {
    let cal = calendar(for: timezoneIdentifier)
    let comps = cal.dateComponents([.year, .month, .day], from: now)
    let year = comps.year ?? 2026
    let month = comps.month ?? 1

    switch preset {
    case .thisMonth, .custom:
      let start = firstDayOfMonth(year: year, month: month)
      let end = lastDayOfMonth(year: year, month: month, calendar: cal)
      return CalendarDateRange(from: start, to: end)
    case .lastMonth:
      let (prevYear, prevMonth) = shiftMonth(year: year, month: month, delta: -1)
      let start = firstDayOfMonth(year: prevYear, month: prevMonth)
      let end = lastDayOfMonth(year: prevYear, month: prevMonth, calendar: cal)
      return CalendarDateRange(from: start, to: end)
    case .lastThreeMonths:
      let (startYear, startMonth) = shiftMonth(year: year, month: month, delta: -2)
      let start = firstDayOfMonth(year: startYear, month: startMonth)
      let end = lastDayOfMonth(year: year, month: month, calendar: cal)
      return CalendarDateRange(from: start, to: end)
    }
  }

  /// Elapsed days in a `[from, to]` range capped by `today` in the Space timezone (minimum 1).
  public static func elapsedDays(
    from: String,
    to: String,
    now: Date = Date(),
    timezoneIdentifier: String
  ) -> Int {
    let today = calendarDate(from: now, timezoneIdentifier: timezoneIdentifier)
    let effectiveEnd = min(to, today)
    guard effectiveEnd >= from,
          let startDate = date(fromCalendarDate: from, timezoneIdentifier: timezoneIdentifier),
          let endDate = date(fromCalendarDate: effectiveEnd, timezoneIdentifier: timezoneIdentifier)
    else {
      return 1
    }
    let cal = calendar(for: timezoneIdentifier)
    let diff = cal.dateComponents([.day], from: startDate, to: endDate).day ?? 0
    return max(1, diff + 1)
  }

  /// Days remaining from Space `today` until `targetYMD` (negative if overdue).
  public static func daysUntil(_ targetYMD: String, now: Date = Date(), timezoneIdentifier: String) -> Int? {
    let today = calendarDate(from: now, timezoneIdentifier: timezoneIdentifier)
    guard let todayDate = date(fromCalendarDate: today, timezoneIdentifier: timezoneIdentifier),
          let targetDate = date(fromCalendarDate: targetYMD, timezoneIdentifier: timezoneIdentifier)
    else {
      return nil
    }
    let cal = calendar(for: timezoneIdentifier)
    return cal.dateComponents([.day], from: todayDate, to: targetDate).day
  }

  /// Smart list date string (`MM-DD` for current year, `yyyy/M/d` for other years).
  public static func shortDisplayDate(_ ymd: String, now: Date = Date(), timezoneIdentifier: String) -> String {
    let parts = ymd.split(separator: "-")
    guard parts.count == 3,
          let year = Int(parts[0]),
          let month = Int(parts[1]),
          let day = Int(parts[2])
    else {
      return ymd
    }
    let cal = calendar(for: timezoneIdentifier)
    let currentYear = cal.component(.year, from: now)
    if year == currentYear {
      return String(format: "%02d-%02d", month, day)
    }
    return "\(year)/\(month)/\(day)"
  }

  /// Parses RFC 3339 / ISO 8601 UTC timestamps with or without fractional seconds.
  public static func parseISO8601(_ value: String?) -> Date? {
    guard let value, !value.isEmpty else { return nil }
    let withFractional = ISO8601DateFormatter()
    withFractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    if let parsed = withFractional.date(from: value) {
      return parsed
    }
    let plain = ISO8601DateFormatter()
    plain.formatOptions = [.withInternetDateTime]
    return plain.date(from: value)
  }

  public static func formatISO8601(_ date: Date) -> String {
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return formatter.string(from: date)
  }

  /// Formats an ISO timestamp for session list / banners in the local or space timezone.
  public static func formatShortDateTime(_ date: Date, timezoneIdentifier: String? = nil) -> String {
    let formatter = DateFormatter()
    formatter.locale = Locale(identifier: "zh_CN")
    formatter.calendar = Calendar(identifier: .gregorian)
    if let timezoneIdentifier {
      formatter.timeZone = timeZone(for: timezoneIdentifier)
    }
    formatter.dateFormat = "MM/dd HH:mm"
    return formatter.string(from: date)
  }

  public static func formatShortDate(_ date: Date, timezoneIdentifier: String? = nil) -> String {
    let formatter = DateFormatter()
    formatter.locale = Locale(identifier: "zh_CN")
    formatter.calendar = Calendar(identifier: .gregorian)
    if let timezoneIdentifier {
      formatter.timeZone = timeZone(for: timezoneIdentifier)
    }
    formatter.dateFormat = "yyyy-MM-dd"
    return formatter.string(from: date)
  }

  public static func formatCountdown(seconds: Int) -> String {
    let safe = max(0, seconds)
    let minutes = safe / 60
    let secs = safe % 60
    return String(format: "%02d:%02d", minutes, secs)
  }

  /// Returns current `YYYY-MM` in the given Space IANA timezone.
  public static func currentMonth(now: Date = Date(), timezoneIdentifier: String) -> String {
    let cal = calendar(for: timezoneIdentifier)
    let comps = cal.dateComponents([.year, .month], from: now)
    let year = comps.year ?? 2026
    let month = comps.month ?? 1
    return String(format: "%04d-%02d", year, month)
  }

  /// Shifts a `YYYY-MM` string by `delta` months (e.g., `-1` for previous month, `+1` for next month).
  public static func shiftMonthString(_ yyyyMM: String, delta: Int) -> String {
    let parts = yyyyMM.split(separator: "-")
    guard parts.count == 2,
          let year = Int(parts[0]),
          let month = Int(parts[1]),
          (1...12).contains(month)
    else {
      return yyyyMM
    }
    let (nextYear, nextMonth) = shiftMonth(year: year, month: month, delta: delta)
    return String(format: "%04d-%02d", max(1970, nextYear), nextMonth)
  }

  private static func firstDayOfMonth(year: Int, month: Int) -> String {
    String(format: "%04d-%02d-01", year, month)
  }

  private static func lastDayOfMonth(year: Int, month: Int, calendar: Calendar) -> String {
    var comps = DateComponents()
    comps.year = year
    comps.month = month
    comps.day = 1
    let date = calendar.date(from: comps) ?? Date()
    let days = calendar.range(of: .day, in: .month, for: date)?.count ?? 28
    return String(format: "%04d-%02d-%02d", year, month, days)
  }

  private static func shiftMonth(year: Int, month: Int, delta: Int) -> (Int, Int) {
    let total = year * 12 + (month - 1) + delta
    let nextYear = total >= 0 ? total / 12 : (total - 11) / 12
    let rem = ((total % 12) + 12) % 12
    return (nextYear, rem + 1)
  }
}
