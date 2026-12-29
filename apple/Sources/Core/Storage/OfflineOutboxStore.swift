import Foundation

public enum OutboxDraftStatus: String, Codable, Equatable, Sendable {
  case pending
  case submitting
  case confirmed
  case unknownAfter7d = "unknown_after_7d"
  case needsAttention = "needs_attention"

  public var label: String {
    switch self {
    case .pending: return "未提交"
    case .submitting: return "提交中"
    case .confirmed: return "已入账"
    case .unknownAfter7d: return "超 7 天待人工核对"
    case .needsAttention: return "需人工处理"
    }
  }
}

public enum OutboxAttachmentUploadStatus: String, Codable, Equatable, Sendable {
  case pending
  case uploaded
  case failed
}

public enum OutboxStoreError: Error, LocalizedError, Equatable, Sendable {
  case applicationSupportUnavailable
  case corruptedStoreFile(detail: String)
  case unsupportedSchemaVersion(found: Int, supported: Int)
  case partitionMetadataMismatch
  case ioFailure(detail: String)
  case partitionInvalidated

  public var errorDescription: String? {
    switch self {
    case .applicationSupportUnavailable:
      return "系统 Application Support 目录不可用，已拒绝回退至临时目录，离线草稿写入已中止。"
    case .corruptedStoreFile:
      return "本地离线草稿文件无法解码，已完整保留原文件并禁止覆盖写入，请人工排查恢复。"
    case .unsupportedSchemaVersion(let found, let supported):
      return "本地离线草稿版本（v\(found)）与当前客户端（v\(supported)）不兼容，已保留原文件并禁止覆盖写入。"
    case .partitionMetadataMismatch:
      return "本地离线草稿分区元数据不一致，已保留原文件并禁止覆盖写入。"
    case .ioFailure(let detail):
      return "读取或写入离线草稿失败（\(detail)），已禁止覆盖原文件。"
    case .partitionInvalidated:
      return "该账号的离线草稿分区已被主动销毁，已拒绝晚到任务重建草稿。"
    }
  }
}

public struct StagedOutboxAttachment: Codable, Equatable, Identifiable, Sendable {
  public let id: UUID
  public let filename: String
  public let mimeType: String
  public let sizeBytes: Int64
  public let localRelativePath: String
  public var uploadStatus: OutboxAttachmentUploadStatus
  public var uploadedFileID: String?
  public var lastError: String?

  public init(
    id: UUID = UUID(),
    filename: String,
    mimeType: String,
    sizeBytes: Int64,
    localRelativePath: String,
    uploadStatus: OutboxAttachmentUploadStatus = .pending,
    uploadedFileID: String? = nil,
    lastError: String? = nil
  ) {
    self.id = id
    self.filename = filename
    self.mimeType = mimeType
    self.sizeBytes = sizeBytes
    self.localRelativePath = localRelativePath
    self.uploadStatus = uploadStatus
    self.uploadedFileID = uploadedFileID
    self.lastError = lastError
  }
}

public struct ConfirmedRecordLink: Codable, Equatable, Sendable {
  public let resourceID: String
  public let paymentID: String?
  public let orderID: String?
  public let confirmedAt: Date

  public init(resourceID: String, paymentID: String? = nil, orderID: String? = nil, confirmedAt: Date) {
    self.resourceID = resourceID
    self.paymentID = paymentID
    self.orderID = orderID
    self.confirmedAt = confirmedAt
  }
}

public enum OutboxRecordPayload: Codable, Equatable, Sendable {
  case expense(PurchaseRecordRequest)
  case income(IncomeRecordRequest)
  case transfer(TransferRecordRequest)
  case refund(RefundRecordRequest)

  public var kind: QuickRecordKind {
    switch self {
    case .expense: return .expense
    case .income: return .income
    case .transfer: return .transfer
    case .refund: return .refund
    }
  }

  public var amountCents: Int64 {
    switch self {
    case .expense(let r): return r.amountCents
    case .income(let r): return r.amountCents
    case .transfer(let r): return r.amountCents
    case .refund(let r): return r.amountCents
    }
  }

  public var currency: String {
    switch self {
    case .expense(let r): return r.paymentCurrency
    case .income(let r): return r.currency
    case .transfer(let r): return r.currency
    case .refund(let r): return r.currency
    }
  }

  public var displayTitle: String {
    switch self {
    case .expense(let r): return r.title
    case .income(let r): return r.title
    case .transfer(let r): return r.transferType.label
    case .refund(let r): return r.counterpartyName ?? "退款记录"
    }
  }

  public var displayDate: String? {
    switch self {
    case .expense(let r): return r.paidOn
    case .income(let r): return r.receivedOn
    case .transfer(let r): return r.transferredOn
    case .refund(let r): return r.refundedOn
    }
  }
}

public struct OutboxDraft: Codable, Equatable, Identifiable, Sendable {
  public static let idempotencyTTLSeconds: TimeInterval = 7 * 24 * 60 * 60

  public let id: UUID
  public let origin: String
  public let userID: String
  public let spaceID: String
  public let spaceName: String
  public let spaceTimezone: String
  public let baseCurrency: String
  /// Immutable per logical operation. NEVER rotated on retry or after the 7-day server TTL.
  public let idempotencyKey: String
  public let createdAt: Date
  public var updatedAt: Date
  public var payload: OutboxRecordPayload
  public var stagedAttachments: [StagedOutboxAttachment]
  public var confirmedRecord: ConfirmedRecordLink?
  public var status: OutboxDraftStatus
  public var lastErrorCode: String?
  public var lastErrorMessage: String?
  public var attemptCount: Int
  public var lastAttemptAt: Date?

  public init(
    id: UUID = UUID(),
    origin: String,
    userID: String,
    spaceID: String,
    spaceName: String,
    spaceTimezone: String,
    baseCurrency: String,
    idempotencyKey: String,
    createdAt: Date,
    updatedAt: Date? = nil,
    payload: OutboxRecordPayload,
    stagedAttachments: [StagedOutboxAttachment] = [],
    confirmedRecord: ConfirmedRecordLink? = nil,
    status: OutboxDraftStatus = .pending,
    lastErrorCode: String? = nil,
    lastErrorMessage: String? = nil,
    attemptCount: Int = 0,
    lastAttemptAt: Date? = nil
  ) {
    self.id = id
    self.origin = origin
    self.userID = userID
    self.spaceID = spaceID
    self.spaceName = spaceName
    self.spaceTimezone = spaceTimezone
    self.baseCurrency = baseCurrency
    self.idempotencyKey = idempotencyKey
    self.createdAt = createdAt
    self.updatedAt = updatedAt ?? createdAt
    self.payload = payload
    self.stagedAttachments = stagedAttachments
    self.confirmedRecord = confirmedRecord
    self.status = status
    self.lastErrorCode = lastErrorCode
    self.lastErrorMessage = lastErrorMessage
    self.attemptCount = attemptCount
    self.lastAttemptAt = lastAttemptAt
  }

  public var idempotencyExpiresAt: Date {
    createdAt.addingTimeInterval(Self.idempotencyTTLSeconds)
  }

  public func isPastIdempotencyTTL(now: Date) -> Bool {
    confirmedRecord == nil && now >= idempotencyExpiresAt
  }

  public var pendingAttachmentCount: Int {
    stagedAttachments.filter { $0.uploadStatus != .uploaded }.count
  }

  public var isUnfinished: Bool {
    status != .confirmed
  }
}

/// Persistent Ledger Offline Outbox (aligned with item:893 & P1-3/P1-4 durability hardening):
/// 1. Stored strictly under `Application Support/LedgerOutbox/<originHash>/<userHash>/` (NEVER `Caches`, NEVER `tmp`).
/// 2. Partitioned strictly by `(originHash, userId)` — Account B can NEVER see or read Account A's drafts.
/// 3. Files protected with `NSFileProtectionCompleteUnlessOpen` on iOS and `0700`/`0600` POSIX permissions.
/// 4. Only a missing `outbox.json` is treated as empty; decode/IO/schema-version errors preserve the original
///    file verbatim on disk and block any destructive overwrite write (P1-4).
/// 5. Per-partition invalidation epoch rejects late writes from in-flight tasks after active destroy (P1-3).
public actor OfflineOutboxStore {
  public static let schemaVersion = 1

  private struct StoreFile: Codable, Sendable {
    let schemaVersion: Int
    let origin: String
    let userID: String
    var drafts: [OutboxDraft]
  }

  private let baseDirectoryResult: Result<URL, OutboxStoreError>
  private var partitionEpochs: [SubjectPartition: UInt64] = [:]

  /// Resolves `Application Support/LedgerOutbox`. NEVER falls back to temporary or Caches directories (P1-4).
  public static func defaultBaseDirectory(
    appSupportURLProvider: () -> URL? = {
      FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
    }
  ) throws -> URL {
    guard let appSupport = appSupportURLProvider() else {
      throw OutboxStoreError.applicationSupportUnavailable
    }
    return appSupport.appendingPathComponent("LedgerOutbox", isDirectory: true)
  }

  public init(baseDirectory: URL? = nil) {
    if let baseDirectory {
      self.baseDirectoryResult = .success(baseDirectory)
    } else {
      do {
        self.baseDirectoryResult = .success(try Self.defaultBaseDirectory())
      } catch let error as OutboxStoreError {
        self.baseDirectoryResult = .failure(error)
      } catch {
        self.baseDirectoryResult = .failure(.applicationSupportUnavailable)
      }
    }
  }

  /// Initializer for testing missing Application Support behavior without falling back to `tmp`.
  public init(unavailableReason: OutboxStoreError) {
    self.baseDirectoryResult = .failure(unavailableReason)
  }

  public func resolveBaseDirectory() throws -> URL {
    try baseDirectoryResult.get()
  }

  public func currentEpoch(for partition: SubjectPartition) -> UInt64 {
    partitionEpochs[partition] ?? 0
  }

  public func partitionDirectory(for partition: SubjectPartition) throws -> URL {
    try resolveBaseDirectory()
      .appendingPathComponent(partition.originHash, isDirectory: true)
      .appendingPathComponent(partition.userHash, isDirectory: true)
  }

  public func attachmentsDirectory(for partition: SubjectPartition) throws -> URL {
    try partitionDirectory(for: partition).appendingPathComponent("attachments", isDirectory: true)
  }

  public func outboxFileURL(for partition: SubjectPartition) throws -> URL {
    try partitionDirectory(for: partition).appendingPathComponent("outbox.json", isDirectory: false)
  }

  /// Loads all drafts strictly belonging to `partition`, applying crash recovery & 7-day TTL transitions.
  /// Throws `OutboxStoreError` (preserving the original file on disk) on any decode/IO/schema error!
  public func loadDraftsThrowing(for partition: SubjectPartition, now: Date = Date()) throws -> [OutboxDraft] {
    var drafts = try readRawDraftsThrowing(for: partition)
    var mutated = false

    for index in drafts.indices {
      if drafts[index].status == .submitting {
        if drafts[index].isPastIdempotencyTTL(now: now) {
          drafts[index].status = .unknownAfter7d
          drafts[index].lastErrorCode = "idempotency_ttl_expired"
          drafts[index].lastErrorMessage = "已超过服务端 7 天幂等保留窗口，请先核对账本确认是否已入账，切勿盲目重投。"
        } else {
          drafts[index].status = .pending
        }
        drafts[index].updatedAt = now
        mutated = true
      } else if drafts[index].status == .pending && drafts[index].isPastIdempotencyTTL(now: now) {
        drafts[index].status = .unknownAfter7d
        drafts[index].lastErrorCode = "idempotency_ttl_expired"
        drafts[index].lastErrorMessage = "已超过服务端 7 天幂等保留窗口，请先核对账本确认是否已入账，系统已停止队列且不会换键重投。"
        drafts[index].updatedAt = now
        mutated = true
      }
    }

    if mutated {
      try writeRawDrafts(drafts, for: partition)
    }

    return drafts.sorted { $0.createdAt > $1.createdAt }
  }

  /// Convenience non-throwing loader for read-only callers that do not mutate disk.
  public func loadDrafts(for partition: SubjectPartition, now: Date = Date()) -> [OutboxDraft] {
    (try? loadDraftsThrowing(for: partition, now: now)) ?? []
  }

  /// Returns unfinished draft count; if an existing `outbox.json` cannot be decoded/read, returns at least 1
  /// so active logout still triggers a hard confirmation rather than silently losing an unreadable file.
  public func unfinishedDraftCount(for partition: SubjectPartition, now: Date = Date()) -> Int {
    do {
      return try loadDraftsThrowing(for: partition, now: now).filter(\.isUnfinished).count
    } catch {
      if let url = try? outboxFileURL(for: partition),
         FileManager.default.fileExists(atPath: url.path) {
        return 1
      }
      return 0
    }
  }

  /// Saves pending receipt attachments into Application Support and returns staged metadata.
  public func stageAttachments(
    _ attachments: [PendingUploadAttachment],
    for partition: SubjectPartition,
    expectedEpoch: UInt64? = nil
  ) throws -> [StagedOutboxAttachment] {
    try verifyEpoch(expectedEpoch, for: partition)
    // Verify store is healthy before staging new files (blocks writes against a corrupted outbox).
    _ = try readRawDraftsThrowing(for: partition)
    guard !attachments.isEmpty else { return [] }

    let attachDir = try attachmentsDirectory(for: partition)
    try ensureProtectedDirectory(attachDir)

    var staged: [StagedOutboxAttachment] = []
    for item in attachments {
      try verifyEpoch(expectedEpoch, for: partition)
      let ext = URL(fileURLWithPath: item.filename).pathExtension
      let safeExt = ext.isEmpty ? "bin" : ext.replacingOccurrences(of: "/", with: "")
      let relative = "attachments/\(item.id.uuidString).\(safeExt)"
      let targetURL = try partitionDirectory(for: partition).appendingPathComponent(relative, isDirectory: false)
      try writeProtectedAtomic(data: item.data, to: targetURL)
      staged.append(
        StagedOutboxAttachment(
          id: item.id,
          filename: item.filename,
          mimeType: item.mimeType,
          sizeBytes: Int64(item.data.count),
          localRelativePath: relative
        )
      )
    }
    return staged
  }

  public func readStagedAttachmentData(
    _ attachment: StagedOutboxAttachment,
    for partition: SubjectPartition,
    expectedEpoch: UInt64? = nil
  ) throws -> Data {
    try verifyEpoch(expectedEpoch, for: partition)
    let url = try partitionDirectory(for: partition)
      .appendingPathComponent(attachment.localRelativePath, isDirectory: false)
      .standardizedFileURL
    let expectedPrefix = try attachmentsDirectory(for: partition).standardizedFileURL.path
    guard url.path.hasPrefix(expectedPrefix) else {
      throw LedgerAPIError.invalidResponse
    }
    return try Data(contentsOf: url)
  }

  /// Inserts or updates a draft. Hard-blocks overwrite if existing `outbox.json` is unreadable/corrupt/newer-schema,
  /// and rejects late writes whose `expectedEpoch` was invalidated by `destroyPartition`.
  public func upsertDraft(
    _ draft: OutboxDraft,
    for partition: SubjectPartition,
    expectedEpoch: UInt64? = nil
  ) throws {
    precondition(draft.origin == partition.origin && draft.userID == partition.userID,
                 "Outbox draft partition mismatch")
    try verifyEpoch(expectedEpoch, for: partition)
    var drafts = try readRawDraftsThrowing(for: partition)
    if let index = drafts.firstIndex(where: { $0.id == draft.id }) {
      drafts[index] = draft
    } else {
      drafts.append(draft)
    }
    try writeRawDrafts(drafts, for: partition)
  }

  /// Removes a single draft and its staged local attachment files from `partition`.
  public func removeDraft(
    id: UUID,
    for partition: SubjectPartition,
    expectedEpoch: UInt64? = nil
  ) throws {
    try verifyEpoch(expectedEpoch, for: partition)
    var drafts = try readRawDraftsThrowing(for: partition)
    if let existing = drafts.first(where: { $0.id == id }) {
      deleteStagedFiles(existing.stagedAttachments, for: partition)
    }
    drafts.removeAll { $0.id == id }
    try writeRawDrafts(drafts, for: partition)
  }

  public func removeStagedFiles(for attachments: [StagedOutboxAttachment], partition: SubjectPartition) {
    deleteStagedFiles(attachments, for: partition)
  }

  /// Explicitly destroys all drafts and staged attachments for `partition`
  /// and bumps the partition's invalidation epoch so any in-flight late write is rejected (P1-3).
  public func destroyPartition(_ partition: SubjectPartition) {
    partitionEpochs[partition, default: 0] &+= 1
    if let dir = try? partitionDirectory(for: partition) {
      try? FileManager.default.removeItem(at: dir)
    }
  }

  private func verifyEpoch(_ expectedEpoch: UInt64?, for partition: SubjectPartition) throws {
    if let expectedEpoch, currentEpoch(for: partition) != expectedEpoch {
      throw OutboxStoreError.partitionInvalidated
    }
  }

  /// P1-4 Hard Rule: ONLY a non-existent file returns `[]`.
  /// Any IO, decode, schemaVersion, or metadata mismatch preserves the file untouched and throws!
  private func readRawDraftsThrowing(for partition: SubjectPartition) throws -> [OutboxDraft] {
    let url = try outboxFileURL(for: partition)
    let fm = FileManager.default
    guard fm.fileExists(atPath: url.path) else {
      return []
    }

    let data: Data
    do {
      data = try Data(contentsOf: url)
    } catch let nsError as NSError {
      if nsError.domain == NSCocoaErrorDomain && nsError.code == NSFileReadNoSuchFileError {
        return []
      }
      if nsError.domain == NSPOSIXErrorDomain && nsError.code == Int(ENOENT) {
        return []
      }
      throw OutboxStoreError.ioFailure(detail: nsError.localizedDescription)
    }

    let decoder = JSONDecoder()
    decoder.dateDecodingStrategy = .iso8601
    let file: StoreFile
    do {
      file = try decoder.decode(StoreFile.self, from: data)
    } catch {
      // Preserve original file verbatim on disk!
      throw OutboxStoreError.corruptedStoreFile(detail: error.localizedDescription)
    }

    guard file.schemaVersion == Self.schemaVersion else {
      throw OutboxStoreError.unsupportedSchemaVersion(found: file.schemaVersion, supported: Self.schemaVersion)
    }
    guard file.origin == partition.origin && file.userID == partition.userID else {
      throw OutboxStoreError.partitionMetadataMismatch
    }
    return file.drafts.filter { $0.origin == partition.origin && $0.userID == partition.userID }
  }

  private func writeRawDrafts(_ drafts: [OutboxDraft], for partition: SubjectPartition) throws {
    let dir = try partitionDirectory(for: partition)
    try ensureProtectedDirectory(dir)
    let file = StoreFile(
      schemaVersion: Self.schemaVersion,
      origin: partition.origin,
      userID: partition.userID,
      drafts: drafts
    )
    let encoder = JSONEncoder()
    encoder.dateEncodingStrategy = .iso8601
    encoder.outputFormatting = [.sortedKeys]
    let data = try encoder.encode(file)
    try writeProtectedAtomic(data: data, to: try outboxFileURL(for: partition))
  }

  private func deleteStagedFiles(_ attachments: [StagedOutboxAttachment], for partition: SubjectPartition) {
    guard let baseDir = try? partitionDirectory(for: partition) else { return }
    let fm = FileManager.default
    for item in attachments {
      let url = baseDir.appendingPathComponent(item.localRelativePath, isDirectory: false)
      try? fm.removeItem(at: url)
    }
  }

  private func ensureProtectedDirectory(_ url: URL) throws {
    let fm = FileManager.default
    if !fm.fileExists(atPath: url.path) {
      var attrs: [FileAttributeKey: Any] = [.posixPermissions: NSNumber(value: 0o700)]
      #if os(iOS)
      attrs[.protectionKey] = FileProtectionType.completeUnlessOpen
      #endif
      try fm.createDirectory(at: url, withIntermediateDirectories: true, attributes: attrs)
    }
    var mutableURL = url
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    try? mutableURL.setResourceValues(values)
  }

  private func writeProtectedAtomic(data: Data, to fileURL: URL) throws {
    #if os(iOS)
    try data.write(to: fileURL, options: [.atomic, .completeFileProtectionUnlessOpen])
    #else
    try data.write(to: fileURL, options: [.atomic])
    #endif
    var attrs: [FileAttributeKey: Any] = [.posixPermissions: NSNumber(value: 0o600)]
    #if os(iOS)
    attrs[.protectionKey] = FileProtectionType.completeUnlessOpen
    #endif
    try? FileManager.default.setAttributes(attrs, ofItemAtPath: fileURL.path)
    var mutableURL = fileURL
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    try? mutableURL.setResourceValues(values)
  }
}
