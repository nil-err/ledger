import XCTest

final class MoneyFormatterTests: XCTestCase {
  func testIntegerCentsFormattingZeroFloatPrecisionLoss() {
    XCTAssertEqual(MoneyFormatter.format(0, currency: "CNY"), "¥0.00")
    XCTAssertEqual(MoneyFormatter.format(5, currency: "CNY"), "¥0.05")
    XCTAssertEqual(MoneyFormatter.format(120_050, currency: "CNY"), "¥1,200.50")
    XCTAssertEqual(MoneyFormatter.format(-50, currency: "USD"), "-$0.50")
    XCTAssertEqual(MoneyFormatter.format(123_456_789, currency: "EUR", signed: true), "+€1,234,567.89")
    XCTAssertEqual(MoneyFormatter.format(9900, currency: "HKD"), "HK$99.00")
    XCTAssertEqual(MoneyFormatter.format(5000, currency: "SGD"), "SGD 50.00")

    // Exact formatting at JS Number.MAX_SAFE_INTEGER (2^53 - 1 = 9,007,199,254,740,991 cents)
    // A naive Double(cents) / 100.0 would lose precision here; pure Int64 division must remain exact.
    XCTAssertEqual(
      MoneyFormatter.format(MoneyFormatter.maxSafeCents, currency: "CNY"),
      "¥90,071,992,547,409.91"
    )
    XCTAssertEqual(
      MoneyFormatter.format(MoneyFormatter.minSafeCents, currency: "CNY"),
      "-¥90,071,992,547,409.91"
    )
  }

  func testPureStringMajorToCentsParsing() throws {
    XCTAssertEqual(try MoneyFormatter.parseMajorToCents("0.1"), 10)
    XCTAssertEqual(try MoneyFormatter.parseMajorToCents("0.20"), 20)
    XCTAssertEqual(try MoneyFormatter.parseMajorToCents("19.99"), 1999)
    XCTAssertEqual(try MoneyFormatter.parseMajorToCents("1,234,567.89"), 123_456_789)
    XCTAssertEqual(try MoneyFormatter.parseMajorToCents("90071992547409.91"), MoneyFormatter.maxSafeCents)
    XCTAssertEqual(try MoneyFormatter.parseMajorToCents("-12.05", allowNegative: true), -1205)
    XCTAssertEqual(try MoneyFormatter.parseMajorToCents("0.00", allowZero: true), 0)

    XCTAssertThrowsError(try MoneyFormatter.parseMajorToCents("")) { error in
      XCTAssertEqual(error as? MoneyParseError, .empty)
    }
    XCTAssertThrowsError(try MoneyFormatter.parseMajorToCents("12.345")) { error in
      XCTAssertEqual(error as? MoneyParseError, .invalidFormat)
    }
    XCTAssertThrowsError(try MoneyFormatter.parseMajorToCents("1e5")) { error in
      XCTAssertEqual(error as? MoneyParseError, .invalidFormat)
    }
    XCTAssertThrowsError(try MoneyFormatter.parseMajorToCents("12,34.50")) { error in
      XCTAssertEqual(error as? MoneyParseError, .invalidFormat)
    }
    XCTAssertThrowsError(try MoneyFormatter.parseMajorToCents("-1.00", allowNegative: false)) { error in
      XCTAssertEqual(error as? MoneyParseError, .negativeNotAllowed)
    }
    XCTAssertThrowsError(try MoneyFormatter.parseMajorToCents("0", allowZero: false)) { error in
      XCTAssertEqual(error as? MoneyParseError, .zeroNotAllowed)
    }
    XCTAssertThrowsError(try MoneyFormatter.parseMajorToCents("90071992547409.92")) { error in
      XCTAssertEqual(error as? MoneyParseError, .outOfRange)
    }
  }

  func testDailyAverageAndShareBasisPointsIntegerMath() {
    XCTAssertEqual(MoneyFormatter.dailyAverageCents(totalCents: 1000, days: 3), 333)
    XCTAssertEqual(MoneyFormatter.dailyAverageCents(totalCents: 2000, days: 3), 667)
    XCTAssertEqual(MoneyFormatter.dailyAverageCents(totalCents: 500, days: 0), 500)
    XCTAssertEqual(MoneyFormatter.formatShareBasisPoints(0), "0.0%")
    XCTAssertEqual(MoneyFormatter.formatShareBasisPoints(1234), "12.3%")
    XCTAssertEqual(MoneyFormatter.formatShareBasisPoints(10_000), "100.0%")
  }

  func testSpaceTimezoneCalendarDateNeverFallsBackToUTC() {
    // 2026-12-30T18:30:00Z is 2026-12-31 in Asia/Shanghai (+08:00), but 2026-12-30 in UTC and America/Los_Angeles (-08:00).
    let instant = SpaceDateHelper.parseISO8601("2026-12-30T18:30:00Z")!
    XCTAssertEqual(SpaceDateHelper.calendarDate(from: instant, timezoneIdentifier: "Asia/Shanghai"), "2026-12-31")
    XCTAssertEqual(SpaceDateHelper.calendarDate(from: instant, timezoneIdentifier: "America/Los_Angeles"), "2026-12-30")
  }
}
