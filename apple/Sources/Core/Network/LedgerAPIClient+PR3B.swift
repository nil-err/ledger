import Foundation

public extension LedgerAPIClient {
  // MARK: - Review Queue (`/api/spaces/:spaceId/review-queue*`)

  func fetchReviewQueue(
    spaceID: String,
    type: ReviewQueueFilterKind? = nil,
    includeSources: Bool = true,
    credentials: RequestCredentials
  ) async throws -> ReviewQueueResponse {
    let encodedSpace = encodePathSegment(spaceID)
    var items: [URLQueryItem] = []
    if includeSources {
      items.append(URLQueryItem(name: "sources", value: "1"))
    }
    if let type, type != .all {
      items.append(URLQueryItem(name: "type", value: type.rawValue))
    }
    let request = try buildAuthorizedRequest(
      method: "GET",
      path: "/api/spaces/\(encodedSpace)/review-queue",
      queryItems: items,
      credentials: credentials
    )
    return try await executeJSON(request, responseType: ReviewQueueResponse.self)
  }

  func fetchRefundTarget(
    spaceID: String,
    orderItemID: String,
    credentials: RequestCredentials
  ) async throws -> RefundTargetDTO {
    let encodedSpace = encodePathSegment(spaceID)
    let request = try buildAuthorizedRequest(
      method: "GET",
      path: "/api/spaces/\(encodedSpace)/review-queue/target",
      queryItems: [URLQueryItem(name: "order_item_id", value: orderItemID)],
      credentials: credentials
    )
    return try await executeJSON(request, responseType: RefundTargetDTO.self)
  }

  func confirmReviewAction<Body: Encodable & Sendable>(
    spaceID: String,
    body: Body,
    idempotencyKey: String? = nil,
    credentials: RequestCredentials
  ) async throws {
    let encodedSpace = encodePathSegment(spaceID)
    let encodedBody = try encoder.encode(body)
    var extraHeaders: [String: String] = [:]
    if let idempotencyKey, !idempotencyKey.isEmpty {
      extraHeaders["Idempotency-Key"] = idempotencyKey
    }
    let request = try buildAuthorizedRequest(
      method: "POST",
      path: "/api/spaces/\(encodedSpace)/review-queue/confirm",
      credentials: credentials,
      body: encodedBody,
      contentType: "application/json",
      extraHeaders: extraHeaders
    )
    _ = try await executeRaw(request, expectedStatuses: [200, 201])
  }

  func resolveReviewAction<Body: Encodable & Sendable>(
    spaceID: String,
    body: Body,
    idempotencyKey: String? = nil,
    credentials: RequestCredentials
  ) async throws {
    let encodedSpace = encodePathSegment(spaceID)
    let encodedBody = try encoder.encode(body)
    var extraHeaders: [String: String] = [:]
    if let idempotencyKey, !idempotencyKey.isEmpty {
      extraHeaders["Idempotency-Key"] = idempotencyKey
    }
    let request = try buildAuthorizedRequest(
      method: "POST",
      path: "/api/spaces/\(encodedSpace)/review-queue/resolve",
      credentials: credentials,
      body: encodedBody,
      contentType: "application/json",
      extraHeaders: extraHeaders
    )
    _ = try await executeRaw(request, expectedStatuses: [200, 201])
  }

  // MARK: - Import Mappings & Batches (`/api/spaces/:spaceId/import-*`)

  func listImportMappings(
    spaceID: String,
    credentials: RequestCredentials
  ) async throws -> [ImportMappingProfileDTO] {
    let encodedSpace = encodePathSegment(spaceID)
    let request = try buildAuthorizedRequest(
      method: "GET",
      path: "/api/spaces/\(encodedSpace)/import-mappings",
      credentials: credentials
    )
    return try await executeJSON(request, responseType: ImportMappingListResponse.self).profiles
  }

  func upsertWalletImportMapping(
    spaceID: String,
    sourcePlatform: String,
    sourceAccountID: String,
    mapping: WalletMappingConfigPayload,
    credentials: RequestCredentials
  ) async throws -> ImportMappingProfileDTO {
    struct UpsertWalletMappingBody: Encodable {
      let sourcePlatform: String
      let sourceAccountID: String
      let mapping: WalletMappingConfigPayload

      enum CodingKeys: String, CodingKey {
        case mapping
        case sourcePlatform = "source_platform"
        case sourceAccountID = "source_account_id"
      }
    }
    let encodedSpace = encodePathSegment(spaceID)
    let body = try encoder.encode(
      UpsertWalletMappingBody(
        sourcePlatform: sourcePlatform,
        sourceAccountID: sourceAccountID,
        mapping: mapping
      )
    )
    let request = try buildAuthorizedRequest(
      method: "PUT",
      path: "/api/spaces/\(encodedSpace)/import-mappings",
      credentials: credentials,
      body: body,
      contentType: "application/json"
    )
    return try await executeJSON(request, responseType: UpsertImportMappingResponse.self).profile
  }

  func listImportBatches(
    spaceID: String,
    limit: Int = 25,
    offset: Int = 0,
    credentials: RequestCredentials
  ) async throws -> ImportBatchListResponse {
    let encodedSpace = encodePathSegment(spaceID)
    let request = try buildAuthorizedRequest(
      method: "GET",
      path: "/api/spaces/\(encodedSpace)/import-batches",
      queryItems: [
        URLQueryItem(name: "limit", value: String(limit)),
        URLQueryItem(name: "offset", value: String(offset)),
      ],
      credentials: credentials
    )
    return try await executeJSON(request, responseType: ImportBatchListResponse.self)
  }

  func fetchImportBatch(
    spaceID: String,
    batchID: String,
    credentials: RequestCredentials
  ) async throws -> ImportBatchDTO {
    let encodedSpace = encodePathSegment(spaceID)
    let encodedBatch = encodePathSegment(batchID)
    let request = try buildAuthorizedRequest(
      method: "GET",
      path: "/api/spaces/\(encodedSpace)/import-batches/\(encodedBatch)",
      credentials: credentials
    )
    return try await executeJSON(request, responseType: ImportBatchDTO.self)
  }

  func fetchImportBatchRecords(
    spaceID: String,
    batchID: String,
    disposition: ImportRecordDisposition? = nil,
    limit: Int = 25,
    offset: Int = 0,
    credentials: RequestCredentials
  ) async throws -> ImportRecordsListResponse {
    let encodedSpace = encodePathSegment(spaceID)
    let encodedBatch = encodePathSegment(batchID)
    var items = [
      URLQueryItem(name: "limit", value: String(limit)),
      URLQueryItem(name: "offset", value: String(offset)),
    ]
    if let disposition {
      items.append(URLQueryItem(name: "disposition", value: disposition.rawValue))
    }
    let request = try buildAuthorizedRequest(
      method: "GET",
      path: "/api/spaces/\(encodedSpace)/import-batches/\(encodedBatch)/records",
      queryItems: items,
      credentials: credentials
    )
    return try await executeJSON(request, responseType: ImportRecordsListResponse.self)
  }

  func createImportBatch(
    spaceID: String,
    metadataJSON: String,
    idempotencyKey: String,
    credentials: RequestCredentials
  ) async throws -> ImportBatchDTO {
    let encodedSpace = encodePathSegment(spaceID)
    guard let body = metadataJSON.data(using: .utf8) else {
      throw LedgerAPIError.invalidResponse
    }
    let request = try buildAuthorizedRequest(
      method: "POST",
      path: "/api/spaces/\(encodedSpace)/import-batches",
      credentials: credentials,
      body: body,
      contentType: "application/json",
      extraHeaders: ["Idempotency-Key": idempotencyKey]
    )
    return try await executeJSON(request, responseType: ImportBatchDTO.self, expectedStatuses: [200, 201])
  }

  func uploadImportOriginal(
    spaceID: String,
    batchID: String,
    data: Data,
    credentials: RequestCredentials
  ) async throws {
    let encodedSpace = encodePathSegment(spaceID)
    let encodedBatch = encodePathSegment(batchID)
    let request = try buildAuthorizedRequest(
      method: "PUT",
      path: "/api/spaces/\(encodedSpace)/import-batches/\(encodedBatch)/original",
      credentials: credentials,
      body: data,
      contentType: "application/octet-stream"
    )
    _ = try await executeRaw(request, expectedStatuses: [200, 204])
  }

  func downloadImportOriginal(
    spaceID: String,
    batchID: String,
    credentials: RequestCredentials
  ) async throws -> Data {
    let encodedSpace = encodePathSegment(spaceID)
    let encodedBatch = encodePathSegment(batchID)
    let request = try buildAuthorizedRequest(
      method: "GET",
      path: "/api/spaces/\(encodedSpace)/import-batches/\(encodedBatch)/original",
      credentials: credentials
    )
    return try await executeRaw(request, expectedStatuses: [200]).body
  }

  func uploadImportChunk(
    spaceID: String,
    batchID: String,
    chunkJSON: String,
    credentials: RequestCredentials
  ) async throws -> ImportChunkAckDTO {
    let encodedSpace = encodePathSegment(spaceID)
    let encodedBatch = encodePathSegment(batchID)
    guard let body = chunkJSON.data(using: .utf8) else {
      throw LedgerAPIError.invalidResponse
    }
    let request = try buildAuthorizedRequest(
      method: "POST",
      path: "/api/spaces/\(encodedSpace)/import-batches/\(encodedBatch)/chunks",
      credentials: credentials,
      body: body,
      contentType: "application/json"
    )
    return try await executeJSON(request, responseType: ImportChunkAckDTO.self)
  }

  func commitImportBatch(
    spaceID: String,
    batchID: String,
    batchSize: Int = 250,
    credentials: RequestCredentials
  ) async throws -> ImportBatchDTO {
    struct CommitBody: Encodable {
      let batchSize: Int
      enum CodingKeys: String, CodingKey { case batchSize = "batch_size" }
    }
    let encodedSpace = encodePathSegment(spaceID)
    let encodedBatch = encodePathSegment(batchID)
    let body = try encoder.encode(CommitBody(batchSize: batchSize))
    let request = try buildAuthorizedRequest(
      method: "POST",
      path: "/api/spaces/\(encodedSpace)/import-batches/\(encodedBatch)/commit",
      credentials: credentials,
      body: body,
      contentType: "application/json"
    )
    return try await executeJSON(request, responseType: ImportBatchDTO.self)
  }

  func rollbackImportBatch(
    spaceID: String,
    batchID: String,
    batchSize: Int = 100,
    credentials: RequestCredentials
  ) async throws -> ImportBatchDTO {
    struct RollbackBody: Encodable {
      let batchSize: Int
      enum CodingKeys: String, CodingKey { case batchSize = "batch_size" }
    }
    let encodedSpace = encodePathSegment(spaceID)
    let encodedBatch = encodePathSegment(batchID)
    let body = try encoder.encode(RollbackBody(batchSize: batchSize))
    let request = try buildAuthorizedRequest(
      method: "POST",
      path: "/api/spaces/\(encodedSpace)/import-batches/\(encodedBatch)/rollback",
      credentials: credentials,
      body: body,
      contentType: "application/json"
    )
    return try await executeJSON(request, responseType: ImportBatchDTO.self)
  }

  // MARK: - Fixed Assets (`/api/spaces/:spaceId/fixed-assets`)

  func listFixedAssets(
    spaceID: String,
    status: FixedAssetStatus? = nil,
    credentials: RequestCredentials
  ) async throws -> FixedAssetListResponse {
    let encodedSpace = encodePathSegment(spaceID)
    var items: [URLQueryItem] = []
    if let status {
      items.append(URLQueryItem(name: "status", value: status.rawValue))
    }
    let request = try buildAuthorizedRequest(
      method: "GET",
      path: "/api/spaces/\(encodedSpace)/fixed-assets",
      queryItems: items,
      credentials: credentials
    )
    return try await executeJSON(request, responseType: FixedAssetListResponse.self)
  }

  func getFixedAsset(
    spaceID: String,
    fixedAssetID: String,
    credentials: RequestCredentials
  ) async throws -> FixedAssetDTO {
    struct GetAssetBody: Encodable {
      let action = "get"
      let fixedAssetID: String
      enum CodingKeys: String, CodingKey {
        case action
        case fixedAssetID = "fixed_asset_id"
      }
    }
    let encodedSpace = encodePathSegment(spaceID)
    let body = try encoder.encode(GetAssetBody(fixedAssetID: fixedAssetID))
    let request = try buildAuthorizedRequest(
      method: "POST",
      path: "/api/spaces/\(encodedSpace)/fixed-assets",
      credentials: credentials,
      body: body,
      contentType: "application/json"
    )
    return try await executeJSON(request, responseType: FixedAssetDetailResponse.self).asset
  }

  func createFixedAsset(
    spaceID: String,
    payload: CreateFixedAssetRequest,
    credentials: RequestCredentials
  ) async throws -> FixedAssetDTO {
    let encodedSpace = encodePathSegment(spaceID)
    let body = try encoder.encode(payload)
    let request = try buildAuthorizedRequest(
      method: "POST",
      path: "/api/spaces/\(encodedSpace)/fixed-assets",
      credentials: credentials,
      body: body,
      contentType: "application/json"
    )
    return try await executeJSON(request, responseType: FixedAssetDetailResponse.self).asset
  }

  func updateFixedAsset(
    spaceID: String,
    payload: UpdateFixedAssetRequest,
    credentials: RequestCredentials
  ) async throws -> FixedAssetDTO {
    let encodedSpace = encodePathSegment(spaceID)
    let body = try encoder.encode(payload)
    let request = try buildAuthorizedRequest(
      method: "POST",
      path: "/api/spaces/\(encodedSpace)/fixed-assets",
      credentials: credentials,
      body: body,
      contentType: "application/json"
    )
    return try await executeJSON(request, responseType: FixedAssetDetailResponse.self).asset
  }

  func disposeFixedAsset(
    spaceID: String,
    payload: DisposeFixedAssetRequest,
    credentials: RequestCredentials
  ) async throws -> FixedAssetDTO {
    let encodedSpace = encodePathSegment(spaceID)
    let body = try encoder.encode(payload)
    let request = try buildAuthorizedRequest(
      method: "POST",
      path: "/api/spaces/\(encodedSpace)/fixed-assets",
      credentials: credentials,
      body: body,
      contentType: "application/json"
    )
    return try await executeJSON(request, responseType: FixedAssetDetailResponse.self).asset
  }

  // MARK: - Consumables (`/api/spaces/:spaceId/consumables`)

  func listConsumablesFull(
    spaceID: String,
    status: ConsumableStatusFilter = .all,
    credentials: RequestCredentials
  ) async throws -> ConsumablesFullListResponse {
    let encodedSpace = encodePathSegment(spaceID)
    let request = try buildAuthorizedRequest(
      method: "GET",
      path: "/api/spaces/\(encodedSpace)/consumables",
      queryItems: [URLQueryItem(name: "status", value: status.rawValue)],
      credentials: credentials
    )
    return try await executeJSON(request, responseType: ConsumablesFullListResponse.self)
  }

  func getConsumableDetail(
    spaceID: String,
    consumableID: String,
    credentials: RequestCredentials
  ) async throws -> ConsumableDetailResponse {
    struct GetConsumableBody: Encodable {
      let action = "get"
      let consumableID: String
      enum CodingKeys: String, CodingKey {
        case action
        case consumableID = "consumable_id"
      }
    }
    let encodedSpace = encodePathSegment(spaceID)
    let body = try encoder.encode(GetConsumableBody(consumableID: consumableID))
    let request = try buildAuthorizedRequest(
      method: "POST",
      path: "/api/spaces/\(encodedSpace)/consumables",
      credentials: credentials,
      body: body,
      contentType: "application/json"
    )
    return try await executeJSON(request, responseType: ConsumableDetailResponse.self)
  }

  func executeConsumableCommand<Body: Encodable & Sendable>(
    spaceID: String,
    payload: Body,
    credentials: RequestCredentials
  ) async throws -> ConsumableCommandResponse {
    let encodedSpace = encodePathSegment(spaceID)
    let body = try encoder.encode(payload)
    let request = try buildAuthorizedRequest(
      method: "POST",
      path: "/api/spaces/\(encodedSpace)/consumables",
      credentials: credentials,
      body: body,
      contentType: "application/json"
    )
    return try await executeJSON(request, responseType: ConsumableCommandResponse.self)
  }

  // MARK: - Monthly Reconciliation (`/api/spaces/:spaceId/monthly/:month*`)

  func listMonthlyVersions(
    spaceID: String,
    month: String,
    credentials: RequestCredentials
  ) async throws -> [MonthlyVersionSummaryDTO] {
    let encodedSpace = encodePathSegment(spaceID)
    let encodedMonth = encodePathSegment(month)
    let request = try buildAuthorizedRequest(
      method: "GET",
      path: "/api/spaces/\(encodedSpace)/monthly/\(encodedMonth)",
      credentials: credentials
    )
    return try await executeJSON(request, responseType: MonthlyHistoryResponse.self).versions
  }

  func fetchMonthlySnapshot(
    spaceID: String,
    month: String,
    version: Int,
    credentials: RequestCredentials
  ) async throws -> MonthlySnapshotDTO {
    let encodedSpace = encodePathSegment(spaceID)
    let encodedMonth = encodePathSegment(month)
    let request = try buildAuthorizedRequest(
      method: "GET",
      path: "/api/spaces/\(encodedSpace)/monthly/\(encodedMonth)",
      queryItems: [URLQueryItem(name: "version", value: String(version))],
      credentials: credentials
    )
    return try await executeJSON(request, responseType: MonthlySnapshotDTO.self)
  }

  func fetchMonthlyEvidenceDraft(
    spaceID: String,
    month: String,
    credentials: RequestCredentials
  ) async throws -> MonthlyEvidenceDraftResponse {
    let encodedSpace = encodePathSegment(spaceID)
    let encodedMonth = encodePathSegment(month)
    let request = try buildAuthorizedRequest(
      method: "GET",
      path: "/api/spaces/\(encodedSpace)/monthly/\(encodedMonth)/evidence-draft",
      credentials: credentials
    )
    return try await executeJSON(request, responseType: MonthlyEvidenceDraftResponse.self)
  }

  func saveMonthlyEvidenceDraft(
    spaceID: String,
    month: String,
    sources: [SourceControlInputDTO],
    statements: [StatementEvidenceInputDTO],
    credentials: RequestCredentials
  ) async throws -> MonthlyEvidenceDraftResponse {
    let encodedSpace = encodePathSegment(spaceID)
    let encodedMonth = encodePathSegment(month)
    let body = try encoder.encode(MonthlyEvidenceRequest(sources: sources, statements: statements))
    let request = try buildAuthorizedRequest(
      method: "POST",
      path: "/api/spaces/\(encodedSpace)/monthly/\(encodedMonth)/evidence-draft",
      credentials: credentials,
      body: body,
      contentType: "application/json"
    )
    return try await executeJSON(request, responseType: MonthlyEvidenceDraftResponse.self)
  }

  func previewMonthlyReport(
    spaceID: String,
    month: String,
    sources: [SourceControlInputDTO],
    statements: [StatementEvidenceInputDTO],
    credentials: RequestCredentials
  ) async throws -> MonthlyPreviewResponse {
    let encodedSpace = encodePathSegment(spaceID)
    let encodedMonth = encodePathSegment(month)
    let body = try encoder.encode(MonthlyEvidenceRequest(sources: sources, statements: statements))
    let request = try buildAuthorizedRequest(
      method: "POST",
      path: "/api/spaces/\(encodedSpace)/monthly/\(encodedMonth)/preview",
      credentials: credentials,
      body: body,
      contentType: "application/json"
    )
    return try await executeJSON(request, responseType: MonthlyPreviewResponse.self)
  }

  func confirmMonthlyReport(
    spaceID: String,
    month: String,
    sources: [SourceControlInputDTO],
    statements: [StatementEvidenceInputDTO],
    previewHash: String,
    credentials: RequestCredentials
  ) async throws -> MonthlyConfirmResponse {
    let encodedSpace = encodePathSegment(spaceID)
    let encodedMonth = encodePathSegment(month)
    let body = try encoder.encode(
      MonthlyConfirmRequest(sources: sources, statements: statements, previewHash: previewHash)
    )
    let request = try buildAuthorizedRequest(
      method: "POST",
      path: "/api/spaces/\(encodedSpace)/monthly/\(encodedMonth)/confirm",
      credentials: credentials,
      body: body,
      contentType: "application/json"
    )
    return try await executeJSON(request, responseType: MonthlyConfirmResponse.self)
  }

  // MARK: - Reimbursements (`/api/spaces/:spaceId/reimbursements*`)

  func listReimbursements(
    spaceID: String,
    status: ReimbursementStatus? = nil,
    claimExcessFlagged: Bool? = nil,
    limit: Int = 50,
    offset: Int = 0,
    credentials: RequestCredentials
  ) async throws -> ListReimbursementsResponse {
    let encodedSpace = encodePathSegment(spaceID)
    var items = [
      URLQueryItem(name: "limit", value: String(limit)),
      URLQueryItem(name: "offset", value: String(offset)),
    ]
    if let status {
      items.append(URLQueryItem(name: "status", value: status.rawValue))
    }
    if let claimExcessFlagged {
      items.append(URLQueryItem(name: "claim_excess_flagged", value: claimExcessFlagged ? "true" : "false"))
    }
    let request = try buildAuthorizedRequest(
      method: "GET",
      path: "/api/spaces/\(encodedSpace)/reimbursements",
      queryItems: items,
      credentials: credentials
    )
    return try await executeJSON(request, responseType: ListReimbursementsResponse.self)
  }

  func getReimbursement(
    spaceID: String,
    reimbursementID: String,
    credentials: RequestCredentials
  ) async throws -> ReimbursementDTO {
    let encodedSpace = encodePathSegment(spaceID)
    let encodedID = encodePathSegment(reimbursementID)
    let request = try buildAuthorizedRequest(
      method: "GET",
      path: "/api/spaces/\(encodedSpace)/reimbursements/\(encodedID)",
      credentials: credentials
    )
    return try await executeJSON(request, responseType: ReimbursementDetailResponse.self).reimbursement
  }

  func createReimbursement(
    spaceID: String,
    payload: CreateReimbursementRequest,
    credentials: RequestCredentials
  ) async throws -> ReimbursementDTO {
    let encodedSpace = encodePathSegment(spaceID)
    let body = try encoder.encode(payload)
    let request = try buildAuthorizedRequest(
      method: "POST",
      path: "/api/spaces/\(encodedSpace)/reimbursements",
      credentials: credentials,
      body: body,
      contentType: "application/json"
    )
    return try await executeJSON(request, responseType: ReimbursementDetailResponse.self, expectedStatuses: [200, 201]).reimbursement
  }

  func updateReimbursement(
    spaceID: String,
    reimbursementID: String,
    payload: UpdateReimbursementRequest,
    credentials: RequestCredentials
  ) async throws -> ReimbursementDTO {
    let encodedSpace = encodePathSegment(spaceID)
    let encodedID = encodePathSegment(reimbursementID)
    let body = try encoder.encode(payload)
    let request = try buildAuthorizedRequest(
      method: "PATCH",
      path: "/api/spaces/\(encodedSpace)/reimbursements/\(encodedID)",
      credentials: credentials,
      body: body,
      contentType: "application/json"
    )
    return try await executeJSON(request, responseType: ReimbursementDetailResponse.self).reimbursement
  }

  func deleteReimbursement(
    spaceID: String,
    reimbursementID: String,
    expectedVersion: Int? = nil,
    credentials: RequestCredentials
  ) async throws {
    let encodedSpace = encodePathSegment(spaceID)
    let encodedID = encodePathSegment(reimbursementID)
    var items: [URLQueryItem] = []
    if let expectedVersion {
      items.append(URLQueryItem(name: "expected_version", value: String(expectedVersion)))
    }
    let request = try buildAuthorizedRequest(
      method: "DELETE",
      path: "/api/spaces/\(encodedSpace)/reimbursements/\(encodedID)",
      queryItems: items,
      credentials: credentials
    )
    _ = try await executeRaw(request, expectedStatuses: [200, 204])
  }

  func submitReimbursement(
    spaceID: String,
    reimbursementID: String,
    expectedVersion: Int,
    credentials: RequestCredentials
  ) async throws -> ReimbursementDTO {
    let encodedSpace = encodePathSegment(spaceID)
    let encodedID = encodePathSegment(reimbursementID)
    let body = try encoder.encode(ReimbursementVersionRequest(expectedVersion: expectedVersion))
    let request = try buildAuthorizedRequest(
      method: "POST",
      path: "/api/spaces/\(encodedSpace)/reimbursements/\(encodedID)/submit",
      credentials: credentials,
      body: body,
      contentType: "application/json"
    )
    return try await executeJSON(request, responseType: ReimbursementDetailResponse.self).reimbursement
  }

  func returnReimbursementToDraft(
    spaceID: String,
    reimbursementID: String,
    expectedVersion: Int,
    credentials: RequestCredentials
  ) async throws -> ReimbursementDTO {
    let encodedSpace = encodePathSegment(spaceID)
    let encodedID = encodePathSegment(reimbursementID)
    let body = try encoder.encode(ReimbursementVersionRequest(expectedVersion: expectedVersion))
    let request = try buildAuthorizedRequest(
      method: "POST",
      path: "/api/spaces/\(encodedSpace)/reimbursements/\(encodedID)/return-to-draft",
      credentials: credentials,
      body: body,
      contentType: "application/json"
    )
    return try await executeJSON(request, responseType: ReimbursementDetailResponse.self).reimbursement
  }

  func cancelReimbursement(
    spaceID: String,
    reimbursementID: String,
    expectedVersion: Int,
    credentials: RequestCredentials
  ) async throws -> ReimbursementDTO {
    let encodedSpace = encodePathSegment(spaceID)
    let encodedID = encodePathSegment(reimbursementID)
    let body = try encoder.encode(ReimbursementVersionRequest(expectedVersion: expectedVersion))
    let request = try buildAuthorizedRequest(
      method: "POST",
      path: "/api/spaces/\(encodedSpace)/reimbursements/\(encodedID)/cancel",
      credentials: credentials,
      body: body,
      contentType: "application/json"
    )
    return try await executeJSON(request, responseType: ReimbursementDetailResponse.self).reimbursement
  }

  func recordReimbursementPayout(
    spaceID: String,
    reimbursementID: String,
    payload: RecordReimbursementPayoutRequest,
    credentials: RequestCredentials
  ) async throws {
    let encodedSpace = encodePathSegment(spaceID)
    let encodedID = encodePathSegment(reimbursementID)
    let body = try encoder.encode(payload)
    let request = try buildAuthorizedRequest(
      method: "POST",
      path: "/api/spaces/\(encodedSpace)/reimbursements/\(encodedID)/payouts",
      credentials: credentials,
      body: body,
      contentType: "application/json",
      extraHeaders: ["Idempotency-Key": payload.idempotencyKey]
    )
    _ = try await executeRaw(request, expectedStatuses: [200, 201])
  }

  func recordReimbursementCashReturn(
    spaceID: String,
    reimbursementID: String,
    payload: RecordReimbursementCashReturnRequest,
    credentials: RequestCredentials
  ) async throws {
    let encodedSpace = encodePathSegment(spaceID)
    let encodedID = encodePathSegment(reimbursementID)
    let body = try encoder.encode(payload)
    let request = try buildAuthorizedRequest(
      method: "POST",
      path: "/api/spaces/\(encodedSpace)/reimbursements/\(encodedID)/cash-returns",
      credentials: credentials,
      body: body,
      contentType: "application/json"
    )
    _ = try await executeRaw(request, expectedStatuses: [200, 201])
  }
}
