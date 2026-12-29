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

/// Persistent Ledger Offline Outbox (aligned with item:893 final decision):
/// 1. Stored strictly under `Application Support/LedgerOutbox/<originHash>/<userHash>/` (NEVER `Caches`).
/// 2. Partitioned strictly by `(originHash, userId)` — Account B can NEVER see or read Account A's drafts.
/// 3. Files protected with `NSFileProtectionCompleteUnlessOpen` on iOS and `0700`/`0600` POSIX permissions.
/// 4. Survives passive 401 session revocation; explicitly preserved or destroyed on active logout confirmation.
/// 5. Enforces the 7-day idempotency TTL boundary (`unknown_after_7d`), never rotating `idempotency_key`.
public actor OfflineOutboxStore {
  public static let schemaVersion = 1

  private struct StoreFile: Codable, Sendable {
    let schemaVersion: Int
    let origin: String
    let userID: String
    var drafts: [OutboxDraft]
  }

  public let baseDirectory: URL

  public static func defaultBaseDirectory() -> URL {
    let appSupport = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
      ?? URL(fileURLWithPath: NSTemporaryDirectory(), isDirectory: true)
    return appSupport.appendingPathComponent("LedgerOutbox", isDirectory: true)
  }

  public init(baseDirectory: URL = OfflineOutboxStore.defaultBaseDirectory()) {
    self.baseDirectory = baseDirectory
  }

  public func partitionDirectory(for partition: SubjectPartition) -> URL {
    baseDirectory
      .appendingPathComponent(partition.originHash, isDirectory: true)
      .appendingPathComponent(partition.userHash, isDirectory: true)
  }

  public func attachmentsDirectory(for partition: SubjectPartition) -> URL {
    partitionDirectory(for: partition).appendingPathComponent("attachments", isDirectory: true)
  }

  /// Loads all drafts strictly belonging to `partition`, applying crash recovery & 7-day TTL transitions.
  public func loadDrafts(for partition: SubjectPartition, now: Date = Date()) -> [OutboxDraft] {
    var drafts = readRawDrafts(for: partition)
    var mutated = false

    for index in drafts.indices {
      if drafts[index].status == .submitting {
        // App crashed/restarted while submitting: within 7d window same idempotency_key is safe for manual retry;
        // past 7d window outcome is unknown and must stop for human reconciliation.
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
      try? writeRawDrafts(drafts, for: partition)
    }

    return drafts.sorted { $0.createdAt > $1.createdAt }
  }

  public func unfinishedDraftCount(for partition: SubjectPartition, now: Date = Date()) -> Int {
    loadDrafts(for: partition, now: now).filter(\.isUnfinished).count
  }

  /// Saves pending receipt attachments into Application Support and returns staged metadata.
  public func stageAttachments(
    _ attachments: [PendingUploadAttachment],
    for partition: SubjectPartition
  ) throws -> [StagedOutboxAttachment] {
    guard !attachments.isEmpty else { return [] }
    let attachDir = attachmentsDirectory(for: partition)
    try ensureProtectedDirectory(attachDir)

    var staged: [StagedOutboxAttachment] = []
    for item in attachments {
      let ext = URL(fileURLWithPath: item.filename).pathExtension
      let safeExt = ext.isEmpty ? "bin" : ext.replacingOccurrences(of: "/", with: "")
      let relative = "attachments/\(item.id.uuidString).\(safeExt)"
      let targetURL = partitionDirectory(for: partition).appendingPathComponent(relative, isDirectory: false)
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
    for partition: SubjectPartition
  ) throws -> Data {
    let url = partitionDirectory(for: partition)
      .appendingPathComponent(attachment.localRelativePath, isDirectory: false)
      .standardizedFileURL
    let expectedPrefix = attachmentsDirectory(for: partition).standardizedFileURL.path
    guard url.path.hasPrefix(expectedPrefix) else {
      throw LedgerAPIError.invalidResponse
    }
    return try Data(contentsOf: url)
  }

  public func upsertDraft(_ draft: OutboxDraft, for partition: SubjectPartition) throws {
    precondition(draft.origin == partition.origin && draft.userID == partition.userID,
                 "Outbox draft partition mismatch")
    var drafts = readRawDrafts(for: partition)
    if let index = drafts.firstIndex(where: { $0.id == draft.id }) {
      drafts[index] = draft
    } else {
      drafts.append(draft)
    }
    try writeRawDrafts(drafts, for: partition)
  }

  /// Removes a single draft and its staged local attachment files from `partition`.
  public func removeDraft(id: UUID, for partition: SubjectPartition) throws {
    var drafts = readRawDrafts(for: partition)
    if let existing = drafts.first(where: { $0.id == id }) {
      deleteStagedFiles(existing.stagedAttachments, for: partition)
    }
    drafts.removeAll { $0.id == id }
    try writeRawDrafts(drafts, for: partition)
  }

  /// Deletes staged files for a confirmed draft while optionally pruning the confirmed entry.
  public func removeStagedFiles(for attachments: [StagedOutboxAttachment], partition: SubjectPartition) {
    deleteStagedFiles(attachments, for: partition)
  }

  /// Explicitly destroys all drafts and staged attachments for `partition`
  /// (ONLY invoked when the user explicitly selects "destroy local drafts" on active logout).
  public func destroyPartition(_ partition: SubjectPartition) {
    let dir = partitionDirectory(for: partition)
    try? FileManager.default.removeItem(at: dir)
  }

  private func outboxFileURL(for partition: SubjectPartition) -> URL {
    partitionDirectory(for: partition).appendingPathComponent("outbox.json", isDirectory: false)
  }

  private func readRawDrafts(for partition: SubjectPartition) -> [OutboxDraft] {
    let url = outboxFileURL(for: partition)
    guard let data = try? Data(contentsOf: url) else {
      return []
    }
    let decoder = JSONDecoder()
    decoder.dateDecodingStrategy = .iso8601
    guard let file = try? decoder.decode(StoreFile.self, from: data),
          file.schemaVersion == Self.schemaVersion,
          file.origin == partition.origin,
          file.userID == partition.userID
    else {
      return []
    }
    return file.drafts.filter { $0.origin == partition.origin && $0.userID == partition.userID }
  }

  private func writeRawDrafts(_ drafts: [OutboxDraft], for partition: SubjectPartition) throws {
    let dir = partitionDirectory(for: partition)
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
    try writeProtectedAtomic(data: data, to: outboxFileURL(for: partition))
  }

  private func deleteStagedFiles(_ attachments: [StagedOutboxAttachment], for partition: SubjectPartition) {
    let fm = FileManager.default
    let baseDir = partitionDirectory(for: partition)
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
