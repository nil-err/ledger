import Foundation

public struct LedgerQueryFilter: Equatable, Hashable, Sendable {
  public var dateFrom: String?
  public var dateTo: String?
  public var recordType: LedgerRecordType
  public var search: String
  public var categoryID: String?
  public var fundingAccountID: String?
  public var channelAccountID: String?
  public var accountingType: AccountingType?
  public var excludeNeedsReview: Bool
  public var reimbursementBasis: ReimbursementBasis

  public init(
    dateFrom: String? = nil,
    dateTo: String? = nil,
    recordType: LedgerRecordType = .expenses,
    search: String = "",
    categoryID: String? = nil,
    fundingAccountID: String? = nil,
    channelAccountID: String? = nil,
    accountingType: AccountingType? = nil,
    excludeNeedsReview: Bool = false,
    reimbursementBasis: ReimbursementBasis = .submittedAndReimbursed
  ) {
    self.dateFrom = dateFrom
    self.dateTo = dateTo
    self.recordType = recordType
    self.search = search
    self.categoryID = categoryID
    self.fundingAccountID = fundingAccountID
    self.channelAccountID = channelAccountID
    self.accountingType = accountingType
    self.excludeNeedsReview = excludeNeedsReview
    self.reimbursementBasis = reimbursementBasis
  }

  public var hasActiveFilters: Bool {
    !search.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
      || categoryID != nil
      || fundingAccountID != nil
      || channelAccountID != nil
      || accountingType != nil
      || excludeNeedsReview
  }
}

/// Layer 2 native HTTP client for Ledger (`Authorization: Bearer ldg_app_...`).
/// Invariants:
/// - Never reads or sends browser Cookies, never sends `X-CSRF-Token`, never sends cross-site `Origin`.
/// - Negotiates RFC 9457 Problem Details (`Accept: application/problem+json, application/json`).
/// - Enforces strict origin binding (`targetOrigin == credentials.origin`) before transmitting any token.
public actor LedgerAPIClient {
  public struct RequestCredentials: Equatable, Sendable {
    public let origin: String
    public let token: String
    public let scope: SessionScope
    public let tokenVersion: UInt64

    public init(origin: String, token: String, scope: SessionScope, tokenVersion: UInt64 = 1) {
      self.origin = origin
      self.token = token
      self.scope = scope
      self.tokenVersion = tokenVersion
    }
  }

  private let transport: any HTTPTransport
  private let decoder: JSONDecoder
  private let encoder: JSONEncoder

  public init(transport: any HTTPTransport = URLSessionHTTPTransport()) {
    self.transport = transport
    self.decoder = JSONDecoder()
    self.encoder = JSONEncoder()
  }

  // MARK: - Unauthenticated Endpoints

  public func probeHealth(origin: String) async throws -> HealthzResponse {
    let url = try buildURL(origin: origin, path: "/healthz")
    let request = HTTPRequest(
      method: "GET",
      url: url,
      headers: ["Accept": "application/problem+json, application/json"]
    )
    return try await executeJSON(request, responseType: HealthzResponse.self)
  }

  public func mobileLogin(origin: String, payload: MobileLoginRequest) async throws -> MobileLoginResponse {
    let normalized = try OriginNormalizer.normalize(origin)
    let url = try buildURL(origin: normalized, path: "/api/mobile/auth/login")
    let body = try encoder.encode(payload)
    let request = HTTPRequest(
      method: "POST",
      url: url,
      headers: [
        "Content-Type": "application/json",
        "Accept": "application/problem+json, application/json",
      ],
      body: body
    )
    return try await executeJSON(request, responseType: MobileLoginResponse.self)
  }

  // MARK: - Session & Security Endpoints

  public func refreshMobileSession(credentials: RequestCredentials) async throws -> MobileSessionDTO {
    let request = try buildAuthorizedRequest(
      method: "POST",
      path: "/api/mobile/auth/refresh",
      credentials: credentials
    )
    return try await executeJSON(request, responseType: MobileSessionDTO.self)
  }

  public func logoutMobileSession(credentials: RequestCredentials) async throws {
    let request = try buildAuthorizedRequest(
      method: "POST",
      path: "/api/mobile/auth/logout",
      credentials: credentials
    )
    _ = try await executeRaw(request, expectedStatuses: [200, 204])
  }

  public func fetchMe(credentials: RequestCredentials) async throws -> MeResponse {
    let request = try buildAuthorizedRequest(
      method: "GET",
      path: "/api/mobile/auth/me",
      credentials: credentials
    )
    return try await executeJSON(request, responseType: MeResponse.self)
  }

  public func listSessions(credentials: RequestCredentials) async throws -> [SessionSummaryDTO] {
    let request = try buildAuthorizedRequest(
      method: "GET",
      path: "/api/mobile/auth/sessions",
      credentials: credentials
    )
    let response = try await executeJSON(request, responseType: SessionListResponse.self)
    return response.sessions
  }

  public func revokeSession(sessionID: String, credentials: RequestCredentials) async throws {
    let encodedID = encodePathSegment(sessionID)
    let request = try buildAuthorizedRequest(
      method: "DELETE",
      path: "/api/mobile/auth/sessions/\(encodedID)",
      credentials: credentials
    )
    _ = try await executeRaw(request, expectedStatuses: [200, 204])
  }

  public func revokeAllSessions(credentials: RequestCredentials) async throws -> OkResponse {
    let request = try buildAuthorizedRequest(
      method: "POST",
      path: "/api/mobile/auth/revoke-all",
      credentials: credentials
    )
    return try await executeJSON(request, responseType: OkResponse.self)
  }

  public func reauthenticate(password: String, credentials: RequestCredentials) async throws -> ReauthResponse {
    let body = try encoder.encode(ReauthRequest(password: password))
    let request = try buildAuthorizedRequest(
      method: "POST",
      path: "/api/auth/reauth",
      credentials: credentials,
      body: body,
      contentType: "application/json"
    )
    return try await executeJSON(request, responseType: ReauthResponse.self)
  }

  public func setDefaultSpace(spaceID: String, credentials: RequestCredentials) async throws {
    let encodedSpace = encodePathSegment(spaceID)
    let request = try buildAuthorizedRequest(
      method: "PUT",
      path: "/api/spaces/\(encodedSpace)/default",
      credentials: credentials
    )
    _ = try await executeRaw(request, expectedStatuses: [200, 204])
  }

  // MARK: - Overview, Ledger & Dictionaries

  public func fetchSpendingSummary(
    spaceID: String,
    filter: LedgerQueryFilter,
    credentials: RequestCredentials
  ) async throws -> SpendingSummaryDTO {
    let encodedSpace = encodePathSegment(spaceID)
    var items: [URLQueryItem] = [
      URLQueryItem(name: "reimbursement_basis", value: filter.reimbursementBasis.rawValue),
    ]
    if let from = filter.dateFrom, !from.isEmpty {
      items.append(URLQueryItem(name: "date_from", value: from))
    }
    if let to = filter.dateTo, !to.isEmpty {
      items.append(URLQueryItem(name: "date_to", value: to))
    }
    if let categoryID = filter.categoryID {
      items.append(URLQueryItem(name: "category_id", value: categoryID))
    }
    if let fundingID = filter.fundingAccountID {
      items.append(URLQueryItem(name: "funding_account_id", value: fundingID))
    }
    if let channelID = filter.channelAccountID {
      items.append(URLQueryItem(name: "channel_account_id", value: channelID))
    }
    if let accountingType = filter.accountingType {
      items.append(URLQueryItem(name: "accounting_type", value: accountingType.rawValue))
    }
    if filter.excludeNeedsReview {
      items.append(URLQueryItem(name: "exclude_needs_review", value: "true"))
    }
    let request = try buildAuthorizedRequest(
      method: "GET",
      path: "/api/spaces/\(encodedSpace)/summary",
      queryItems: items,
      credentials: credentials
    )
    return try await executeJSON(request, responseType: SpendingSummaryDTO.self)
  }

  public func fetchLedger(
    spaceID: String,
    filter: LedgerQueryFilter,
    limit: Int = 50,
    offset: Int = 0,
    credentials: RequestCredentials
  ) async throws -> QueryLedgerResponse {
    let encodedSpace = encodePathSegment(spaceID)
    var items: [URLQueryItem] = [
      URLQueryItem(name: "record_type", value: filter.recordType.rawValue),
      URLQueryItem(name: "reimbursement_basis", value: filter.reimbursementBasis.rawValue),
      URLQueryItem(name: "limit", value: String(limit)),
      URLQueryItem(name: "offset", value: String(offset)),
    ]
    if let from = filter.dateFrom, !from.isEmpty {
      items.append(URLQueryItem(name: "date_from", value: from))
    }
    if let to = filter.dateTo, !to.isEmpty {
      items.append(URLQueryItem(name: "date_to", value: to))
    }
    let trimmedSearch = filter.search.trimmingCharacters(in: .whitespacesAndNewlines)
    if !trimmedSearch.isEmpty {
      items.append(URLQueryItem(name: "search", value: trimmedSearch))
    }
    if let categoryID = filter.categoryID {
      items.append(URLQueryItem(name: "category_id", value: categoryID))
    }
    if let fundingID = filter.fundingAccountID {
      items.append(URLQueryItem(name: "funding_account_id", value: fundingID))
    }
    if let channelID = filter.channelAccountID {
      items.append(URLQueryItem(name: "channel_account_id", value: channelID))
    }
    if let accountingType = filter.accountingType {
      items.append(URLQueryItem(name: "accounting_type", value: accountingType.rawValue))
    }
    if filter.excludeNeedsReview {
      items.append(URLQueryItem(name: "exclude_needs_review", value: "true"))
    }
    let request = try buildAuthorizedRequest(
      method: "GET",
      path: "/api/spaces/\(encodedSpace)/ledger",
      queryItems: items,
      credentials: credentials
    )
    return try await executeJSON(request, responseType: QueryLedgerResponse.self)
  }

  public func fetchReviewQueueCount(
    spaceID: String,
    credentials: RequestCredentials
  ) async throws -> ReviewQueueCountDTO {
    let encodedSpace = encodePathSegment(spaceID)
    let request = try buildAuthorizedRequest(
      method: "GET",
      path: "/api/spaces/\(encodedSpace)/review-queue/count",
      credentials: credentials
    )
    return try await executeJSON(request, responseType: ReviewQueueCountDTO.self)
  }

  public func fetchAccounts(
    spaceID: String,
    includeArchived: Bool = false,
    credentials: RequestCredentials
  ) async throws -> [AccountDTO] {
    let encodedSpace = encodePathSegment(spaceID)
    let request = try buildAuthorizedRequest(
      method: "GET",
      path: "/api/spaces/\(encodedSpace)/accounts",
      queryItems: [URLQueryItem(name: "include_archived", value: includeArchived ? "true" : "false")],
      credentials: credentials
    )
    return try await executeJSON(request, responseType: AccountsResponse.self).accounts
  }

  public func fetchCategories(
    spaceID: String,
    direction: String,
    includeArchived: Bool = false,
    credentials: RequestCredentials
  ) async throws -> [CategoryTreeNodeDTO] {
    let encodedSpace = encodePathSegment(spaceID)
    let request = try buildAuthorizedRequest(
      method: "GET",
      path: "/api/spaces/\(encodedSpace)/categories",
      queryItems: [
        URLQueryItem(name: "direction", value: direction),
        URLQueryItem(name: "include_archived", value: includeArchived ? "true" : "false"),
      ],
      credentials: credentials
    )
    return try await executeJSON(request, responseType: CategoriesResponse.self).tree
  }

  public func fetchBeneficiaries(
    spaceID: String,
    includeArchived: Bool = false,
    credentials: RequestCredentials
  ) async throws -> [BeneficiaryDTO] {
    let encodedSpace = encodePathSegment(spaceID)
    let request = try buildAuthorizedRequest(
      method: "GET",
      path: "/api/spaces/\(encodedSpace)/beneficiaries",
      queryItems: [URLQueryItem(name: "include_archived", value: includeArchived ? "true" : "false")],
      credentials: credentials
    )
    return try await executeJSON(request, responseType: BeneficiariesResponse.self).beneficiaries
  }

  public func fetchActiveConsumables(
    spaceID: String,
    credentials: RequestCredentials
  ) async throws -> [ConsumableBriefDTO] {
    let encodedSpace = encodePathSegment(spaceID)
    let request = try buildAuthorizedRequest(
      method: "GET",
      path: "/api/spaces/\(encodedSpace)/consumables",
      queryItems: [URLQueryItem(name: "status", value: "active")],
      credentials: credentials
    )
    return try await executeJSON(request, responseType: ConsumablesListResponse.self).consumables
  }

  // MARK: - Quick Record Idempotent Writes

  public func recordPurchase(
    spaceID: String,
    payload: PurchaseRecordRequest,
    credentials: RequestCredentials
  ) async throws -> PurchaseRecordResponse {
    let encodedSpace = encodePathSegment(spaceID)
    let body = try encoder.encode(payload)
    let request = try buildAuthorizedRequest(
      method: "POST",
      path: "/api/spaces/\(encodedSpace)/purchases",
      credentials: credentials,
      body: body,
      contentType: "application/json",
      extraHeaders: ["Idempotency-Key": payload.idempotencyKey]
    )
    return try await executeJSON(request, responseType: PurchaseRecordResponse.self, expectedStatuses: [200, 201])
  }

  public func recordIncome(
    spaceID: String,
    payload: IncomeRecordRequest,
    credentials: RequestCredentials
  ) async throws -> IncomeRecordResponse {
    let encodedSpace = encodePathSegment(spaceID)
    let body = try encoder.encode(payload)
    let request = try buildAuthorizedRequest(
      method: "POST",
      path: "/api/spaces/\(encodedSpace)/incomes",
      credentials: credentials,
      body: body,
      contentType: "application/json",
      extraHeaders: ["Idempotency-Key": payload.idempotencyKey]
    )
    return try await executeJSON(request, responseType: IncomeRecordResponse.self, expectedStatuses: [200, 201])
  }

  public func recordTransfer(
    spaceID: String,
    payload: TransferRecordRequest,
    credentials: RequestCredentials
  ) async throws -> TransferRecordResponse {
    let encodedSpace = encodePathSegment(spaceID)
    let body = try encoder.encode(payload)
    let request = try buildAuthorizedRequest(
      method: "POST",
      path: "/api/spaces/\(encodedSpace)/transfers",
      credentials: credentials,
      body: body,
      contentType: "application/json",
      extraHeaders: ["Idempotency-Key": payload.idempotencyKey]
    )
    return try await executeJSON(request, responseType: TransferRecordResponse.self, expectedStatuses: [200, 201])
  }

  public func recordRefund(
    spaceID: String,
    payload: RefundRecordRequest,
    credentials: RequestCredentials
  ) async throws -> RefundRecordResponse {
    let encodedSpace = encodePathSegment(spaceID)
    let body = try encoder.encode(payload)
    let request = try buildAuthorizedRequest(
      method: "POST",
      path: "/api/spaces/\(encodedSpace)/refunds",
      credentials: credentials,
      body: body,
      contentType: "application/json",
      extraHeaders: ["Idempotency-Key": payload.idempotencyKey]
    )
    return try await executeJSON(request, responseType: RefundRecordResponse.self, expectedStatuses: [200, 201])
  }

  // MARK: - Attachments (`/api/web/files`)

  public func listAttachments(
    spaceID: String,
    targetType: AttachmentTargetType,
    targetID: String,
    credentials: RequestCredentials
  ) async throws -> [AttachmentDTO] {
    let request = try buildAuthorizedRequest(
      method: "GET",
      path: "/api/web/files",
      queryItems: [
        URLQueryItem(name: "space_id", value: spaceID),
        URLQueryItem(name: "target_type", value: targetType.rawValue),
        URLQueryItem(name: "target_id", value: targetID),
      ],
      credentials: credentials
    )
    return try await executeJSON(request, responseType: ListAttachmentsResponse.self).attachments
  }

  public func uploadAttachment(
    spaceID: String,
    targetType: AttachmentTargetType,
    targetID: String,
    filename: String,
    mimeType: String,
    data: Data,
    credentials: RequestCredentials
  ) async throws -> AttachmentDTO {
    let multipart = MultipartBuilder.buildAttachmentUpload(
      spaceID: spaceID,
      targetType: targetType,
      targetID: targetID,
      filename: filename,
      mimeType: mimeType,
      fileData: data
    )
    let request = try buildAuthorizedRequest(
      method: "POST",
      path: "/api/web/files",
      credentials: credentials,
      body: multipart.body,
      contentType: multipart.contentType
    )
    return try await executeJSON(request, responseType: UploadAttachmentResponse.self, expectedStatuses: [200, 201]).file
  }

  public func downloadAttachmentContent(
    fileID: String,
    credentials: RequestCredentials
  ) async throws -> Data {
    let encodedID = encodePathSegment(fileID)
    let request = try buildAuthorizedRequest(
      method: "GET",
      path: "/api/web/files/\(encodedID)/content",
      queryItems: [URLQueryItem(name: "disposition", value: "inline")],
      credentials: credentials
    )
    let response = try await executeRaw(request, expectedStatuses: [200])
    return response.body
  }

  public func deleteAttachment(
    fileID: String,
    credentials: RequestCredentials
  ) async throws -> DeleteAttachmentResponse {
    let encodedID = encodePathSegment(fileID)
    let request = try buildAuthorizedRequest(
      method: "DELETE",
      path: "/api/web/files/\(encodedID)",
      credentials: credentials
    )
    return try await executeJSON(request, responseType: DeleteAttachmentResponse.self)
  }

  // MARK: - Internal Request Construction & Origin-Binding Guard

  private func buildURL(origin: String, path: String, queryItems: [URLQueryItem] = []) throws -> URL {
    let normalized: String
    do {
      normalized = try OriginNormalizer.normalize(origin)
    } catch let err as OriginValidationError {
      throw LedgerAPIError.invalidOrigin(err)
    }

    guard var components = URLComponents(string: normalized) else {
      throw LedgerAPIError.invalidOrigin(.invalidURL)
    }
    components.percentEncodedPath = path
    if !queryItems.isEmpty {
      components.queryItems = queryItems
    }
    guard let url = components.url else {
      throw LedgerAPIError.invalidOrigin(.invalidURL)
    }
    return url
  }

  private func buildAuthorizedRequest(
    method: String,
    path: String,
    queryItems: [URLQueryItem] = [],
    credentials: RequestCredentials,
    body: Data? = nil,
    contentType: String? = nil,
    extraHeaders: [String: String] = [:]
  ) throws -> HTTPRequest {
    let url = try buildURL(origin: credentials.origin, path: path, queryItems: queryItems)
    let actualOrigin = OriginNormalizer.origin(of: url) ?? ""
    guard actualOrigin == credentials.scope.origin, actualOrigin == credentials.origin else {
      throw LedgerAPIError.crossOriginTokenMismatch(expected: credentials.scope.origin, actual: actualOrigin)
    }

    var headers: [String: String] = [
      "Authorization": "Bearer \(credentials.token)",
      "Accept": "application/problem+json, application/json",
    ]
    if let contentType {
      headers["Content-Type"] = contentType
    }
    for (k, v) in extraHeaders {
      headers[k] = v
    }
    return HTTPRequest(method: method, url: url, headers: headers, body: body)
  }

  private func executeRaw(
    _ request: HTTPRequest,
    expectedStatuses: Set<Int>
  ) async throws -> HTTPResponse {
    let response = try await transport.send(request)
    guard expectedStatuses.contains(response.statusCode) else {
      throw LedgerAPIError.parseServerError(
        statusCode: response.statusCode,
        data: response.body,
        headers: response.headers
      )
    }
    return response
  }

  private func executeJSON<T: Decodable>(
    _ request: HTTPRequest,
    responseType: T.Type,
    expectedStatuses: Set<Int> = [200]
  ) async throws -> T {
    let response = try await executeRaw(request, expectedStatuses: expectedStatuses)
    do {
      return try decoder.decode(T.self, from: response.body)
    } catch {
      throw LedgerAPIError.decodingFailed(error.localizedDescription)
    }
  }

  private func encodePathSegment(_ raw: String) -> String {
    var allowed = CharacterSet.urlPathAllowed
    allowed.remove(charactersIn: "/?&=#+")
    return raw.addingPercentEncoding(withAllowedCharacters: allowed) ?? raw
  }
}
