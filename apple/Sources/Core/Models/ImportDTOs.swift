import CryptoKit
import Foundation

public enum ImportBatchStatus: String, Codable, Equatable, Sendable {
  case draft
  case committing
  case committed
  case rollingBack = "rolling_back"
  case rolledBack = "rolled_back"

  public var label: String {
    switch self {
    case .draft: return "草稿"
    case .committing: return "提交中"
    case .committed: return "已提交"
    case .rollingBack: return "撤销中"
    case .rolledBack: return "已撤销"
    }
  }
}

public enum ImportRecordDisposition: String, Codable, CaseIterable, Identifiable, Sendable {
  case pending
  case linked
  case enriched
  case ignored
  case conflict

  public var id: String { rawValue }

  public var label: String {
    switch self {
    case .pending: return "待处理"
    case .linked: return "已关联"
    case .enriched: return "已补全"
    case .ignored: return "已忽略"
    case .conflict: return "待核 / 冲突"
    }
  }
}

public struct ImportBatchSummaryMetadata: Codable, Equatable, Sendable {
  public let expectedChunks: Int?
  public let originalSize: Int64?
  public let plannedEnrichmentCount: Int?
  public let plannedRefundMatchCount: Int?

  enum CodingKeys: String, CodingKey {
    case expectedChunks = "expected_chunks"
    case originalSize = "original_size"
    case plannedEnrichmentCount = "planned_enrichment_count"
    case plannedRefundMatchCount = "planned_refund_match_count"
  }
}

public struct ImportBatchDTO: Codable, Equatable, Hashable, Identifiable, Sendable {
  public let id: String
  public let spaceID: String
  public let createdByUserID: String?
  public let sourcePlatform: String
  public let sourceLayer: String
  public let filename: String
  public let sourceFileSha256: String?
  public let status: ImportBatchStatus
  public let version: Int
  public let rowCount: Int
  public let processedCount: Int
  public let chunkCount: Int
  public let enrichedCount: Int
  public let ignoredCount: Int
  public let conflictCount: Int
  public let needsReviewCount: Int
  public let summaryJSON: String
  public let createdAt: String?
  public let committedAt: String?
  public let rolledBackAt: String?

  enum CodingKeys: String, CodingKey {
    case id
    case spaceID = "space_id"
    case createdByUserID = "created_by_user_id"
    case sourcePlatform = "source_platform"
    case sourceLayer = "source_layer"
    case filename
    case sourceFileSha256 = "source_file_sha256"
    case status
    case version
    case rowCount = "row_count"
    case processedCount = "processed_count"
    case chunkCount = "chunk_count"
    case enrichedCount = "enriched_count"
    case ignoredCount = "ignored_count"
    case conflictCount = "conflict_count"
    case needsReviewCount = "needs_review_count"
    case summaryJSON = "summary_json"
    case createdAt = "created_at"
    case committedAt = "committed_at"
    case rolledBackAt = "rolled_back_at"
  }

  public var summaryMetadata: ImportBatchSummaryMetadata? {
    guard let data = summaryJSON.data(using: .utf8) else { return nil }
    return try? JSONDecoder().decode(ImportBatchSummaryMetadata.self, from: data)
  }

  public var hasOriginalFile: Bool {
    (summaryMetadata?.originalSize ?? 0) > 0
  }

  public var isIncompleteUpload: Bool {
    guard let expected = summaryMetadata?.expectedChunks else { return false }
    return !hasOriginalFile || chunkCount != expected
  }

  public var canCommit: Bool {
    guard status == .draft || status == .committing else { return false }
    guard !isIncompleteUpload else { return false }
    if let expected = summaryMetadata?.expectedChunks, expected == 0 {
      return false
    }
    return rowCount > 0
  }

  public var canRollback: Bool {
    status == .draft || status == .rollingBack
  }

  public var platformDisplayLabel: String {
    switch sourcePlatform {
    case "wechat": return "微信"
    case "alipay": return "支付宝"
    default: return sourcePlatform
    }
  }
}

public struct ImportBatchListResponse: Codable, Equatable, Sendable {
  public let spaceID: String
  public let batches: [ImportBatchDTO]
  public let limit: Int
  public let offset: Int

  enum CodingKeys: String, CodingKey {
    case spaceID = "space_id"
    case batches, limit, offset
  }
}

public struct ImportSourceRecordDTO: Codable, Equatable, Hashable, Identifiable, Sendable {
  public let id: String
  public let importBatchID: String?
  public let sourcePlatform: String
  public let sourceLayer: String
  public let sourceRowKey: String
  public let sourceAccountID: String?
  public let currency: String
  public let amountCents: Int64
  public let externalTradeNo: String?
  public let occurredOn: String
  public let direction: String
  public let counterpartyName: String?
  public let disposition: ImportRecordDisposition
  public let dispositionReason: String?
  public let version: Int

  enum CodingKeys: String, CodingKey {
    case id
    case importBatchID = "import_batch_id"
    case sourcePlatform = "source_platform"
    case sourceLayer = "source_layer"
    case sourceRowKey = "source_row_key"
    case sourceAccountID = "source_account_id"
    case currency
    case amountCents = "amount_cents"
    case externalTradeNo = "external_trade_no"
    case occurredOn = "occurred_on"
    case direction
    case counterpartyName = "counterparty_name"
    case disposition
    case dispositionReason = "disposition_reason"
    case version
  }
}

public struct ImportRecordsListResponse: Codable, Equatable, Sendable {
  public let spaceID: String
  public let limit: Int
  public let offset: Int
  public let totalCount: Int
  public let sourceRecords: [ImportSourceRecordDTO]

  enum CodingKeys: String, CodingKey {
    case spaceID = "space_id"
    case limit, offset
    case totalCount = "total_count"
    case sourceRecords = "source_records"
  }
}

public struct ImportChunkAckDTO: Codable, Equatable, Sendable {
  public let batchID: String
  public let chunkIndex: Int
  public let acceptedCount: Int
  public let dedupedCount: Int?
  public let rowCount: Int
  public let idempotentReplay: Bool?

  enum CodingKeys: String, CodingKey {
    case batchID = "batch_id"
    case chunkIndex = "chunk_index"
    case acceptedCount = "accepted_count"
    case dedupedCount = "deduped_count"
    case rowCount = "row_count"
    case idempotentReplay = "idempotent_replay"
  }
}

public struct WalletMappingConfigPayload: Codable, Equatable, Sendable {
  public var kind: String?
  public var channelAccountID: String?
  public var accounts: [String: String]?
  public var beneficiaries: [String: String]?

  enum CodingKeys: String, CodingKey {
    case kind
    case channelAccountID = "channel_account_id"
    case accounts
    case beneficiaries
  }

  public init(
    kind: String? = "wallet",
    channelAccountID: String? = nil,
    accounts: [String: String]? = nil,
    beneficiaries: [String: String]? = nil
  ) {
    self.kind = kind
    self.channelAccountID = channelAccountID
    self.accounts = accounts
    self.beneficiaries = beneficiaries
  }
}

public struct ImportMappingProfileDTO: Codable, Equatable, Identifiable, Sendable {
  public var id: String { "\(sourcePlatform)::\(sourceAccountID)" }
  public let spaceID: String
  public let sourcePlatform: String
  public let sourceAccountID: String
  public let walletMapping: WalletMappingConfigPayload?
  public let rawMappingJSON: String
  public let updatedAt: String

  enum CodingKeys: String, CodingKey {
    case spaceID = "space_id"
    case sourcePlatform = "source_platform"
    case sourceAccountID = "source_account_id"
    case mapping
    case updatedAt = "updated_at"
  }

  public init(
    spaceID: String,
    sourcePlatform: String,
    sourceAccountID: String,
    walletMapping: WalletMappingConfigPayload?,
    rawMappingJSON: String = "{}",
    updatedAt: String
  ) {
    self.spaceID = spaceID
    self.sourcePlatform = sourcePlatform
    self.sourceAccountID = sourceAccountID
    self.walletMapping = walletMapping
    self.rawMappingJSON = rawMappingJSON
    self.updatedAt = updatedAt
  }

  public init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    spaceID = try container.decode(String.self, forKey: .spaceID)
    sourcePlatform = try container.decode(String.self, forKey: .sourcePlatform)
    sourceAccountID = try container.decode(String.self, forKey: .sourceAccountID)
    updatedAt = try container.decode(String.self, forKey: .updatedAt)
    walletMapping = try? container.decode(WalletMappingConfigPayload.self, forKey: .mapping)
    if let rawObj = try? container.decode(JSONAny.self, forKey: .mapping),
       let encoded = try? JSONEncoder().encode(rawObj),
       let text = String(data: encoded, encoding: .utf8) {
      rawMappingJSON = text
    } else {
      rawMappingJSON = "{}"
    }
  }

  public func encode(to encoder: Encoder) throws {
    var container = encoder.container(keyedBy: CodingKeys.self)
    try container.encode(spaceID, forKey: .spaceID)
    try container.encode(sourcePlatform, forKey: .sourcePlatform)
    try container.encode(sourceAccountID, forKey: .sourceAccountID)
    try container.encode(updatedAt, forKey: .updatedAt)
    if let walletMapping {
      try container.encode(walletMapping, forKey: .mapping)
    }
  }
}

public struct ImportMappingListResponse: Codable, Equatable, Sendable {
  public let spaceID: String
  public let profiles: [ImportMappingProfileDTO]

  enum CodingKeys: String, CodingKey {
    case spaceID = "space_id"
    case profiles
  }
}

public struct UpsertImportMappingResponse: Codable, Equatable, Sendable {
  public let spaceID: String
  public let profile: ImportMappingProfileDTO

  enum CodingKeys: String, CodingKey {
    case spaceID = "space_id"
    case profile
  }
}

// MARK: - Offline Statement Engine Models

public enum StatementInputKind: String, CaseIterable, Identifiable, Sendable {
  case wallet
  case bank

  public var id: String { rawValue }
  public var label: String {
    switch self {
    case .wallet: return "微信 / 支付宝账单"
    case .bank: return "银行 CSV 账单"
    }
  }
}

public struct IncomingStatementFile: Identifiable, Equatable, Sendable {
  public let id: UUID
  public let filename: String
  public let fileExtension: String
  public let data: Data
  public let sha256: String
  public let receivedAt: Date

  public static let maxSizeBytes = 32 * 1024 * 1024
  public static let supportedExtensions: Set<String> = ["csv", "xlsx", "zip"]

  public init(id: UUID = UUID(), filename: String, data: Data, receivedAt: Date = Date()) {
    self.id = id
    self.filename = filename
    self.fileExtension = URL(fileURLWithPath: filename).pathExtension.lowercased()
    self.data = data
    self.sha256 = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    self.receivedAt = receivedAt
  }

  public var formattedSize: String {
    ByteCountFormatter.string(fromByteCount: Int64(data.count), countStyle: .file)
  }
}

public struct StatementLineErrorDTO: Codable, Equatable, Identifiable, Sendable {
  public var id: String { "\(line)-\(reason)" }
  public let line: Int
  public let reason: String
}

public struct StatementSampleRowDTO: Codable, Equatable, Identifiable, Sendable {
  public var id: String { "\(line)-\(occurredOn)-\(subject)" }
  public let line: Int
  public let occurredOn: String
  public let direction: String
  public let subject: String
  public let amountCents: Int64?
  public let currency: String
  public let held: Bool
  public let issues: [String]

  enum CodingKeys: String, CodingKey {
    case line, direction, subject, currency, held, issues
    case occurredOn = "occurred_on"
    case amountCents = "amount_cents"
  }
}

public struct StatementHeldRowDTO: Codable, Equatable, Identifiable, Sendable {
  public var id: String { "\(line)-\(rowKey)" }
  public let line: Int
  public let rowKey: String
  public let reason: String
  public let time: String
  public let subject: String
  public let amountCents: Int64
  public let method: String

  enum CodingKeys: String, CodingKey {
    case line, reason, time, subject, method
    case rowKey = "row_key"
    case amountCents = "amount_cents"
  }
}

/// Passwordless intermediate parsed wallet records bound to `sourceFileSHA256`,
/// allowing `buildWalletDraftPlan` to run without passwords while rejecting reuse on any other file (P1-1 + R2 P0).
public struct PreparedWalletStatementDTO: Codable, Equatable, Sendable {
  public struct RecordLineDTO: Codable, Equatable, Sendable {
    public let line: Int
    public let fields: [String: String]

    public init(line: Int, fields: [String: String]) {
      self.line = line
      self.fields = fields
    }
  }

  public let platform: String
  public let fileExtension: String
  public let sourceFileSHA256: String
  public let truncatedFooterLines: Int
  public let records: [RecordLineDTO]

  enum CodingKeys: String, CodingKey {
    case platform, records
    case fileExtension = "extension"
    case sourceFileSHA256 = "source_file_sha256"
    case truncatedFooterLines = "truncated_footer_lines"
  }

  public init(
    platform: String,
    fileExtension: String,
    sourceFileSHA256: String,
    truncatedFooterLines: Int,
    records: [RecordLineDTO]
  ) {
    self.platform = platform
    self.fileExtension = fileExtension
    self.sourceFileSHA256 = sourceFileSHA256
    self.truncatedFooterLines = truncatedFooterLines
    self.records = records
  }
}

public struct StatementInspectResult: Codable, Equatable, Sendable {
  public let kind: String
  public let platform: String
  public let fileExtension: String
  public let fileSha256: String?
  public let totalCount: Int
  public let readyCount: Int
  public let missingAccountCount: Int
  public let heldCount: Int
  public let truncatedFooterLines: Int
  public let periodFirst: String
  public let periodLast: String
  public let methodKeys: [String]
  public let beneficiaryKeys: [String]
  public let heldRows: [StatementHeldRowDTO]
  public let bankHeaders: [String]
  public let errors: [StatementLineErrorDTO]
  public let sampleRows: [StatementSampleRowDTO]
  public let preparedWallet: PreparedWalletStatementDTO?

  enum CodingKeys: String, CodingKey {
    case kind, platform, errors
    case fileExtension = "file_extension"
    case fileSha256 = "file_sha256"
    case totalCount = "total_count"
    case readyCount = "ready_count"
    case missingAccountCount = "missing_account_count"
    case heldCount = "held_count"
    case truncatedFooterLines = "truncated_footer_lines"
    case periodFirst = "period_first"
    case periodLast = "period_last"
    case methodKeys = "method_keys"
    case beneficiaryKeys = "beneficiary_keys"
    case heldRows = "held_rows"
    case bankHeaders = "bank_headers"
    case sampleRows = "sample_rows"
    case preparedWallet = "prepared_wallet"
  }

  public var platformDisplayLabel: String {
    switch platform {
    case "wechat": return "微信账单"
    case "alipay": return "支付宝账单"
    case "bank_csv": return "银行 CSV"
    default: return platform
    }
  }
}

public struct StatementDraftPlanDTO: Codable, Equatable, Sendable {
  public let idempotencyKey: String
  public let metadataJSON: String
  public let bodies: [String]
  public let requestHash: String
  public let confirmation: String
  public let chunkCount: Int
  public let rowCount: Int

  enum CodingKeys: String, CodingKey {
    case bodies, confirmation
    case idempotencyKey = "idempotency_key"
    case metadataJSON = "metadata_json"
    case requestHash = "request_hash"
    case chunkCount = "chunk_count"
    case rowCount = "row_count"
  }
}

public struct StatementDraftBuildResult: Codable, Equatable, Sendable {
  public let platform: String
  public let fileExtension: String
  public let fileSha256: String
  public let periodFirst: String
  public let periodLast: String
  public let totalCount: Int
  public let readyCount: Int
  public let missingAccountCount: Int
  public let heldCount: Int
  public let truncatedFooterLines: Int
  public let errors: [StatementLineErrorDTO]
  public let sampleRows: [StatementSampleRowDTO]
  public let plan: StatementDraftPlanDTO?

  enum CodingKeys: String, CodingKey {
    case platform, errors, plan
    case fileExtension = "file_extension"
    case fileSha256 = "file_sha256"
    case periodFirst = "period_first"
    case periodLast = "period_last"
    case totalCount = "total_count"
    case readyCount = "ready_count"
    case missingAccountCount = "missing_account_count"
    case heldCount = "held_count"
    case truncatedFooterLines = "truncated_footer_lines"
    case sampleRows = "sample_rows"
  }
}

public struct WalletMappingInput: Encodable, Equatable, Sendable {
  public var sourceAccountID: String
  public var channelAccountID: String?
  public var accounts: [String: String]
  public var beneficiaries: [String: String]
  public var decisions: [String: String]

  enum CodingKeys: String, CodingKey {
    case sourceAccountID = "source_account_id"
    case channelAccountID = "channel_account_id"
    case accounts
    case beneficiaries
    case decisions
  }

  public init(
    sourceAccountID: String,
    channelAccountID: String? = nil,
    accounts: [String: String] = [:],
    beneficiaries: [String: String] = [:],
    decisions: [String: String] = [:]
  ) {
    self.sourceAccountID = sourceAccountID
    self.channelAccountID = channelAccountID
    self.accounts = accounts
    self.beneficiaries = beneficiaries
    self.decisions = decisions
  }

  public func encode(to encoder: Encoder) throws {
    var container = encoder.container(keyedBy: CodingKeys.self)
    try container.encode(sourceAccountID, forKey: .sourceAccountID)
    if let channelAccountID, !channelAccountID.isEmpty {
      try container.encode(channelAccountID, forKey: .channelAccountID)
    }
    if !accounts.isEmpty {
      try container.encode(accounts, forKey: .accounts)
    }
    if !beneficiaries.isEmpty {
      try container.encode(beneficiaries, forKey: .beneficiaries)
    }
    if !decisions.isEmpty {
      try container.encode(decisions, forKey: .decisions)
    }
  }
}

/// Lightweight arbitrary JSON helper for preserving unknown bank mapping profile structures.
public enum JSONAny: Codable, Equatable, Sendable {
  case null
  case bool(Bool)
  case int(Int64)
  case double(Double)
  case string(String)
  case array([JSONAny])
  case object([String: JSONAny])

  public init(from decoder: Decoder) throws {
    let container = try decoder.singleValueContainer()
    if container.decodeNil() {
      self = .null
    } else if let b = try? container.decode(Bool.self) {
      self = .bool(b)
    } else if let i = try? container.decode(Int64.self) {
      self = .int(i)
    } else if let d = try? container.decode(Double.self) {
      self = .double(d)
    } else if let s = try? container.decode(String.self) {
      self = .string(s)
    } else if let a = try? container.decode([JSONAny].self) {
      self = .array(a)
    } else if let o = try? container.decode([String: JSONAny].self) {
      self = .object(o)
    } else {
      throw DecodingError.dataCorruptedError(in: container, debugDescription: "Unsupported JSON value")
    }
  }

  public func encode(to encoder: Encoder) throws {
    var container = encoder.singleValueContainer()
    switch self {
    case .null: try container.encodeNil()
    case .bool(let b): try container.encode(b)
    case .int(let i): try container.encode(i)
    case .double(let d): try container.encode(d)
    case .string(let s): try container.encode(s)
    case .array(let a): try container.encode(a)
    case .object(let o): try container.encode(o)
    }
  }
}
