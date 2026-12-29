import Foundation

public enum MoneyParseError: Error, LocalizedError, Equatable, Sendable {
  case empty
  case invalidFormat
  case negativeNotAllowed
  case zeroNotAllowed
  case outOfRange

  public var errorDescription: String? {
    switch self {
    case .empty:
      return "请输入金额。"
    case .invalidFormat:
      return "请输入最多两位小数的有效金额（例如 28.50 或 1,234.56）。"
    case .negativeNotAllowed:
      return "金额不能为负数。"
    case .zeroNotAllowed:
      return "金额必须大于 0。"
    case .outOfRange:
      return "金额超出服务端允许的安全整数范围。"
    }
  }
}

/// Pure `Int64` minor-unit (`*_cents`) money formatter and parser.
/// Never uses `Double` or `Float` for monetary arithmetic or display.
public enum MoneyFormatter: Sendable {
  /// Matches JavaScript `Number.MAX_SAFE_INTEGER` enforced by the Ledger server (`2^53 - 1`).
  public static let maxSafeCents: Int64 = 9_007_199_254_740_991
  public static let minSafeCents: Int64 = -9_007_199_254_740_991

  private static let currencySymbols: [String: String] = [
    "CNY": "¥",
    "USD": "$",
    "EUR": "€",
    "GBP": "£",
    "HKD": "HK$",
    "JPY": "JP¥",
  ]

  public static func currencyPrefix(for currency: String) -> String {
    let code = currency.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
    if let symbol = currencySymbols[code] {
      return symbol
    }
    return code.isEmpty ? "" : "\(code) "
  }

  /// Formats integer minor units (`*_cents`) with thousands separators and currency prefix.
  /// Example: `120050, "CNY"` -> `"¥1,200.50"`, `-50, "USD"` -> `"-$0.50"`.
  public static func format(_ cents: Int64, currency: String, signed: Bool = false) -> String {
    let isNegative = cents < 0
    let magnitude = cents.magnitude
    let major = magnitude / 100
    let minor = magnitude % 100

    let groupedMajor = groupThousands(major)
    let minorText = minor < 10 ? "0\(minor)" : "\(minor)"
    let prefix = currencyPrefix(for: currency)
    let sign: String
    if isNegative {
      sign = "-"
    } else if signed && cents > 0 {
      sign = "+"
    } else {
      sign = ""
    }
    return "\(sign)\(prefix)\(groupedMajor).\(minorText)"
  }

  /// Formats integer minor units to plain decimal input string without currency symbol or commas.
  /// Example: `12050` -> `"120.50"`, `-5` -> `"-0.05"`.
  public static func centsToDecimalInput(_ cents: Int64) -> String {
    let isNegative = cents < 0
    let magnitude = cents.magnitude
    let major = magnitude / 100
    let minor = magnitude % 100
    let minorText = minor < 10 ? "0\(minor)" : "\(minor)"
    return "\(isNegative ? "-" : "")\(major).\(minorText)"
  }

  /// Parses a user-entered decimal major-unit string (e.g. "28.5", "1,234.56") into exact `Int64` cents
  /// using pure ASCII character parsing and checked integer math (zero floating-point involvement).
  public static func parseMajorToCents(
    _ raw: String,
    allowNegative: Bool = false,
    allowZero: Bool = true
  ) throws -> Int64 {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else {
      throw MoneyParseError.empty
    }

    var working = trimmed
    var isNegative = false
    if working.hasPrefix("-") {
      isNegative = true
      working.removeFirst()
    } else if working.hasPrefix("+") {
      working.removeFirst()
    }

    guard !working.isEmpty else {
      throw MoneyParseError.invalidFormat
    }
    if isNegative && !allowNegative {
      throw MoneyParseError.negativeNotAllowed
    }

    let parts = working.split(separator: ".", maxSplits: 2, omittingEmptySubsequences: false)
    guard parts.count <= 2 else {
      throw MoneyParseError.invalidFormat
    }

    let integerPartRaw = String(parts[0])
    let fractionPartRaw = parts.count == 2 ? String(parts[1]) : ""

    // Validate integer part (either plain digits or valid thousands grouping `1,234,567`)
    let cleanInteger: String
    if integerPartRaw.contains(",") {
      let groups = integerPartRaw.split(separator: ",", omittingEmptySubsequences: false)
      guard groups.count >= 2,
            let first = groups.first,
            (1...3).contains(first.count),
            isAllASCIIDigits(first),
            groups.dropFirst().allSatisfy({ $0.count == 3 && isAllASCIIDigits($0) })
      else {
        throw MoneyParseError.invalidFormat
      }
      cleanInteger = groups.joined()
    } else {
      guard !integerPartRaw.isEmpty, isAllASCIIDigits(integerPartRaw) else {
        throw MoneyParseError.invalidFormat
      }
      cleanInteger = integerPartRaw
    }

    // Validate fractional part (if decimal point present, require 1-2 digits)
    let minorValue: UInt64
    if parts.count == 2 {
      guard (1...2).contains(fractionPartRaw.count), isAllASCIIDigits(fractionPartRaw) else {
        throw MoneyParseError.invalidFormat
      }
      let padded = fractionPartRaw.count == 1 ? fractionPartRaw + "0" : fractionPartRaw
      guard let parsedMinor = UInt64(padded) else {
        throw MoneyParseError.invalidFormat
      }
      minorValue = parsedMinor
    } else {
      minorValue = 0
    }

    // Parse major digits with overflow protection
    var majorValue: UInt64 = 0
    let maxAllowedMagnitude = UInt64(maxSafeCents)
    for scalar in cleanInteger.unicodeScalars {
      let digit = UInt64(scalar.value - 48)
      let (mul, mulOverflow) = majorValue.multipliedReportingOverflow(by: 10)
      if mulOverflow { throw MoneyParseError.outOfRange }
      let (sum, sumOverflow) = mul.addingReportingOverflow(digit)
      if sumOverflow { throw MoneyParseError.outOfRange }
      majorValue = sum
      if majorValue > maxAllowedMagnitude / 100 + 1 {
        throw MoneyParseError.outOfRange
      }
    }

    let (majorCents, scaleOverflow) = majorValue.multipliedReportingOverflow(by: 100)
    if scaleOverflow { throw MoneyParseError.outOfRange }
    let (totalMagnitude, addOverflow) = majorCents.addingReportingOverflow(minorValue)
    if addOverflow || totalMagnitude > maxAllowedMagnitude {
      throw MoneyParseError.outOfRange
    }

    if totalMagnitude == 0 {
      if !allowZero { throw MoneyParseError.zeroNotAllowed }
      return 0
    }

    let signedValue = Int64(totalMagnitude)
    return isNegative ? -signedValue : signedValue
  }

  /// Computes integer daily average (rounded half up) purely with `Int64` arithmetic.
  public static func dailyAverageCents(totalCents: Int64, days: Int) -> Int64 {
    let safeDays = Int64(max(1, days))
    let isNegative = totalCents < 0
    let magnitude = totalCents.magnitude
    let divisor = UInt64(safeDays)
    let rounded = (magnitude + divisor / 2) / divisor
    let capped = min(rounded, UInt64(Int64.max))
    return isNegative ? -Int64(capped) : Int64(capped)
  }

  /// Formats basis points (e.g. `1234` -> `"12.3%"`) purely with integer arithmetic.
  public static func formatShareBasisPoints(_ shareBps: Int) -> String {
    let clamped = max(0, shareBps)
    let whole = clamped / 100
    let tenths = (clamped % 100) / 10
    return "\(whole).\(tenths)%"
  }

  private static func groupThousands(_ value: UInt64) -> String {
    let digits = String(value)
    guard digits.count > 3 else { return digits }
    var result = ""
    result.reserveCapacity(digits.count + (digits.count - 1) / 3)
    var remaining = digits.count
    for ch in digits {
      result.append(ch)
      remaining -= 1
      if remaining > 0 && remaining % 3 == 0 {
        result.append(",")
      }
    }
    return result
  }

  private static func isAllASCIIDigits<S: StringProtocol>(_ value: S) -> Bool {
    !value.isEmpty && value.unicodeScalars.allSatisfy { $0.value >= 48 && $0.value <= 57 }
  }
}
