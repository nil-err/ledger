import Foundation

final class LockedBox<Value>: @unchecked Sendable {
  private let lock = NSLock()
  private var storage: Value

  init(_ initial: Value) {
    self.storage = initial
  }

  var value: Value {
    lock.lock()
    defer { lock.unlock() }
    return storage
  }

  @discardableResult
  func withLock<R>(_ body: (inout Value) -> R) -> R {
    lock.lock()
    defer { lock.unlock() }
    return body(&storage)
  }
}

/// Thread-safe scripted HTTP transport for deterministic vertical-slice tests.
final class MockHTTPTransport: HTTPTransport, @unchecked Sendable {
  typealias Handler = @Sendable (HTTPRequest) async throws -> HTTPResponse

  private let lock = NSLock()
  private var handler: Handler
  private var _recordedRequests: [HTTPRequest] = []

  init(handler: @escaping Handler) {
    self.handler = handler
  }

  func setHandler(_ newHandler: @escaping Handler) {
    lock.lock()
    defer { lock.unlock() }
    self.handler = newHandler
  }

  var recordedRequests: [HTTPRequest] {
    lock.lock()
    defer { lock.unlock() }
    return _recordedRequests
  }

  func clearRecordedRequests() {
    lock.lock()
    defer { lock.unlock() }
    _recordedRequests.removeAll()
  }

  func send(_ request: HTTPRequest) async throws -> HTTPResponse {
    let activeHandler: Handler = lock.withLock {
      _recordedRequests.append(request)
      return handler
    }
    return try await activeHandler(request)
  }
}

/// Thread-safe controllable clock for testing 7-day idempotency TTL, 7d silent refresh, 89/90d absolute cap, and 10m Reauth.
final class MutableClock: @unchecked Sendable {
  private let lock = NSLock()
  private var current: Date

  init(_ start: Date = Date(timeIntervalSince1970: 1_798_600_000)) {
    self.current = start
  }

  var now: Date {
    lock.lock()
    defer { lock.unlock() }
    return current
  }

  func advance(seconds: TimeInterval) {
    lock.lock()
    defer { lock.unlock() }
    current = current.addingTimeInterval(seconds)
  }

  func advance(days: Int) {
    advance(seconds: TimeInterval(days) * 24 * 60 * 60)
  }

  func provider() -> @Sendable () -> Date {
    { [self] in self.now }
  }
}

enum TestFixtures {
  static let originA = "https://ledger.example.com"
  static let sharedSpace = SpaceDTO(
    id: "spc_household_01",
    kind: .household,
    name: "家庭账本",
    timezone: "Asia/Shanghai",
    baseCurrency: "CNY",
    baseCurrencyLocked: true,
    role: .owner
  )

  static func makeTempDirectory(prefix: String = "ledger-core-tests") throws -> URL {
    let dir = FileManager.default.temporaryDirectory
      .appendingPathComponent("\(prefix)-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    return dir
  }

  static func jsonResponse<T: Encodable>(_ object: T, status: Int = 200, headers: [String: String] = [:]) throws -> HTTPResponse {
    let data = try JSONEncoder().encode(object)
    var allHeaders = headers
    allHeaders["Content-Type"] = "application/json"
    return HTTPResponse(statusCode: status, headers: allHeaders, body: data)
  }

  static func problemResponse(
    status: Int,
    code: String,
    details: [String: Any]? = nil,
    headers: [String: String] = [:]
  ) throws -> HTTPResponse {
    var dict: [String: Any] = [
      "type": "urn:ledger:problem:\(code)",
      "title": "Error",
      "status": status,
      "code": code,
      "error": code,
      "request_id": UUID().uuidString,
    ]
    if let details {
      dict["details"] = details
    }
    let data = try JSONSerialization.data(withJSONObject: dict)
    var allHeaders = headers
    allHeaders["Content-Type"] = "application/problem+json"
    return HTTPResponse(statusCode: status, headers: allHeaders, body: data)
  }

  static func loginResponse(
    userID: String,
    displayName: String,
    token: String,
    sessionID: String = UUID().uuidString,
    now: Date,
    spaces: [SpaceDTO] = [sharedSpace]
  ) -> MobileLoginResponse {
    let expiresAt = SpaceDateHelper.formatISO8601(now.addingTimeInterval(30 * 24 * 60 * 60))
    let absoluteAt = SpaceDateHelper.formatISO8601(now.addingTimeInterval(90 * 24 * 60 * 60))
    return MobileLoginResponse(
      token: token,
      sessionID: sessionID,
      expiresAt: expiresAt,
      absoluteExpiresAt: absoluteAt,
      totpEnabled: true,
      recoveryCodeUsed: false,
      remainingRecoveryCodes: 8,
      reauthExpiresAt: nil,
      user: UserDTO(id: userID, displayName: displayName, isAdmin: false),
      defaultSpaceID: spaces.first?.id,
      spaces: spaces
    )
  }

  static func sampleSummary(spaceID: String = sharedSpace.id, dailyExpenseCents: Int64) -> SpendingSummaryDTO {
    SpendingSummaryDTO(
      spaceID: spaceID,
      baseCurrency: "CNY",
      timezone: "Asia/Shanghai",
      asOfOn: "2026-12-30",
      dailyExpenseGrossBaseCents: dailyExpenseCents,
      dailyExpenseNetBaseCents: dailyExpenseCents,
      dailyItemCount: 3,
      assetPurchaseNetBaseCents: 499_900,
      assetPurchaseCount: 1,
      totalAllItemsNetBaseCents: dailyExpenseCents + 499_900,
      itemCount: 4,
      totalNetExpenseBaseCents: dailyExpenseCents + 499_900,
      totalIncomeBaseCents: 1_500_000,
      realIncomeBaseCents: 1_500_000,
      netBalanceBaseCents: 1_500_000 - dailyExpenseCents - 499_900
    )
  }

  static func emptyLedgerPage(spaceID: String = sharedSpace.id) -> QueryLedgerResponse {
    QueryLedgerResponse(
      spaceID: spaceID,
      baseCurrency: "CNY",
      timezone: "Asia/Shanghai",
      totalCount: 0,
      limit: 50,
      offset: 0,
      hasMore: false,
      items: [],
      incomes: nil,
      orphanRefunds: nil
    )
  }

  static func samplePurchaseRequest(
    idempotencyKey: String,
    title: String = "咖啡与午餐",
    amountCents: Int64 = 3850
  ) -> PurchaseRecordRequest {
    PurchaseRecordRequest(
      idempotencyKey: idempotencyKey,
      merchantName: "示例咖啡店",
      title: title,
      categoryID: "cat_food",
      accountingType: .dailyExpense,
      amountCents: amountCents,
      paymentCurrency: "CNY",
      orderCurrency: "CNY",
      fundingAccountID: "acct_demo_01",
      paidOn: "2026-12-30"
    )
  }
}
