import Foundation

public enum MonthlySourceLayer: String, Codable, CaseIterable, Identifiable, Sendable {
  case payerChannel = "payer_channel"
  case consumerChannel = "consumer_channel"
  case ecommerce
  case bankStatement = "bank_statement"

  public var id: String { rawValue }

  public var label: String {
    switch self {
    case .payerChannel: return "付款方钱包"
    case .consumerChannel: return "消费方钱包"
    case .ecommerce: return "电商账单"
    case .bankStatement: return "银行账单"
    }
  }
}

public struct SourceControlInputDTO: Codable, Equatable, Hashable, Identifiable, Sendable {
  public var id: String { "\(sourcePlatform)|\(sourceLayer.rawValue)|\(sourceAccountID)|\(currency)" }
  public var sourcePlatform: String
  public var sourceLayer: MonthlySourceLayer
  public var sourceAccountID: String
  public var currency: String
  public var count: Int
  public var amountCents: Int64
  public var reference: String

  enum CodingKeys: String, CodingKey {
    case sourcePlatform = "source_platform"
    case sourceLayer = "source_layer"
    case sourceAccountID = "source_account_id"
    case currency, count, reference
    case amountCents = "amount_cents"
  }

  public init(
    sourcePlatform: String,
    sourceLayer: MonthlySourceLayer = .payerChannel,
    sourceAccountID: String,
    currency: String,
    count: Int,
    amountCents: Int64,
    reference: String
  ) {
    self.sourcePlatform = sourcePlatform
    self.sourceLayer = sourceLayer
    self.sourceAccountID = sourceAccountID
    self.currency = currency
    self.count = count
    self.amountCents = amountCents
    self.reference = reference
  }
}

public struct StatementEvidenceInputDTO: Codable, Equatable, Hashable, Identifiable, Sendable {
  public var id: String { "\(accountID)|\(currency)" }
  public var accountID: String
  public var currency: String
  public var reference: String
  public var openingCents: Int64
  public var closingCents: Int64
  public var debitCents: Int64
  public var creditCents: Int64

  enum CodingKeys: String, CodingKey {
    case accountID = "account_id"
    case currency, reference
    case openingCents = "opening_cents"
    case closingCents = "closing_cents"
    case debitCents = "debit_cents"
    case creditCents = "credit_cents"
  }

  public init(
    accountID: String,
    currency: String,
    reference: String,
    openingCents: Int64,
    closingCents: Int64,
    debitCents: Int64,
    creditCents: Int64
  ) {
    self.accountID = accountID
    self.currency = currency
    self.reference = reference
    self.openingCents = openingCents
    self.closingCents = closingCents
    self.debitCents = debitCents
    self.creditCents = creditCents
  }
}

public struct MonthlyEvidenceDraftDTO: Codable, Equatable, Sendable {
  public let spaceID: String
  public let month: String
  public let sources: [SourceControlInputDTO]
  public let statements: [StatementEvidenceInputDTO]
  public let updatedByUserID: String
  public let createdAt: String
  public let updatedAt: String

  enum CodingKeys: String, CodingKey {
    case spaceID = "space_id"
    case month, sources, statements
    case updatedByUserID = "updated_by_user_id"
    case createdAt = "created_at"
    case updatedAt = "updated_at"
  }
}

public struct MonthlyEvidenceDraftResponse: Codable, Equatable, Sendable {
  public let spaceID: String
  public let month: String
  public let draft: MonthlyEvidenceDraftDTO?

  enum CodingKeys: String, CodingKey {
    case spaceID = "space_id"
    case month, draft
  }

  public init(spaceID: String, month: String, draft: MonthlyEvidenceDraftDTO?) {
    self.spaceID = spaceID
    self.month = month
    self.draft = draft
  }

  /// R2 P1-2: Strictly require the `draft` key to exist on wire (`keyNotFound` if omitted!).
  /// Only explicit `"draft": null` decodes as `nil`; non-null drafts must match envelope `space_id` and `month`.
  public init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    let spaceID = try container.decode(String.self, forKey: .spaceID)
    let month = try container.decode(String.self, forKey: .month)
    guard container.contains(.draft) else {
      throw DecodingError.keyNotFound(
        CodingKeys.draft,
        DecodingError.Context(
          codingPath: container.codingPath,
          debugDescription: "Missing required 'draft' key in MonthlyEvidenceDraftResponse"
        )
      )
    }
    let decodedDraft: MonthlyEvidenceDraftDTO?
    if try container.decodeNil(forKey: .draft) {
      decodedDraft = nil
    } else {
      let parsed = try container.decode(MonthlyEvidenceDraftDTO.self, forKey: .draft)
      guard parsed.spaceID == spaceID, parsed.month == month else {
        throw DecodingError.dataCorruptedError(
          forKey: .draft,
          in: container,
          debugDescription: "Draft space_id/month (\(parsed.spaceID)/\(parsed.month)) mismatches response envelope (\(spaceID)/\(month))"
        )
      }
      decodedDraft = parsed
    }
    self.spaceID = spaceID
    self.month = month
    self.draft = decodedDraft
  }

  public func encode(to encoder: Encoder) throws {
    var container = encoder.container(keyedBy: CodingKeys.self)
    try container.encode(spaceID, forKey: .spaceID)
    try container.encode(month, forKey: .month)
    if let draft {
      try container.encode(draft, forKey: .draft)
    } else {
      try container.encodeNil(forKey: .draft)
    }
  }
}

public struct MonthlySourceControlSummaryDTO: Codable, Equatable, Hashable, Sendable {
  public let count: Int
  public let amountCents: Int64
  public let reference: String

  enum CodingKeys: String, CodingKey {
    case count, reference
    case amountCents = "amount_cents"
  }
}

public struct MonthlySourceCoverageDTO: Codable, Equatable, Hashable, Identifiable, Sendable {
  public var id: String { "\(sourcePlatform)|\(sourceLayer.rawValue)|\(sourceAccountID)|\(currency)" }
  public let sourcePlatform: String
  public let sourceLayer: MonthlySourceLayer
  public let sourceAccountID: String
  public let currency: String
  public let count: Int
  public let amountCents: Int64
  public let processed: Int
  public let processedCents: Int64
  public let excluded: Int
  public let excludedCents: Int64
  public let pending: Int
  public let pendingCents: Int64
  public let revisions: Int
  public let conflicts: Int
  public let control: MonthlySourceControlSummaryDTO?
  public let covered: Bool
  public let differenceCents: Int64?

  enum CodingKeys: String, CodingKey {
    case sourcePlatform = "source_platform"
    case sourceLayer = "source_layer"
    case sourceAccountID = "source_account_id"
    case currency, count, processed, excluded, pending, revisions, conflicts, control, covered
    case amountCents = "amount_cents"
    case processedCents = "processed_cents"
    case excludedCents = "excluded_cents"
    case pendingCents = "pending_cents"
    case differenceCents = "difference_cents"
  }

  public var platformDisplayLabel: String {
    switch sourcePlatform {
    case "wechat": return "微信"
    case "alipay": return "支付宝"
    default: return sourcePlatform
    }
  }
}

public struct MonthlyBankStatementSummaryDTO: Codable, Equatable, Hashable, Sendable {
  public let reference: String
  public let openingCents: Int64
  public let closingCents: Int64
  public let debitCents: Int64
  public let creditCents: Int64

  enum CodingKeys: String, CodingKey {
    case reference
    case openingCents = "opening_cents"
    case closingCents = "closing_cents"
    case debitCents = "debit_cents"
    case creditCents = "credit_cents"
  }
}

public struct MonthlyBankBalanceDTO: Codable, Equatable, Hashable, Identifiable, Sendable {
  public let id: String
  public let name: String?
  public let currency: String
  public let fundingSubtype: String
  public let isArchived: Bool?
  public let debitCents: Int64
  public let creditCents: Int64
  public let movementCents: Int64
  public let statement: MonthlyBankStatementSummaryDTO?
  public let differenceCents: Int64?
  public let balanced: Bool

  enum CodingKeys: String, CodingKey {
    case id, name, currency, statement, balanced
    case fundingSubtype = "funding_subtype"
    case isArchived = "is_archived"
    case debitCents = "debit_cents"
    case creditCents = "credit_cents"
    case movementCents = "movement_cents"
    case differenceCents = "difference_cents"
  }

  public var displayTitle: String {
    let kind = fundingSubtype == "credit_card" ? "信用卡" : "储蓄卡"
    let label = (name?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false) ? name! : "未命名银行卡"
    return "\(kind) · \(label)（\(currency)）\(isArchived == true ? " · 已归档" : "")"
  }
}

public struct MonthlyUnassignedFlowDTO: Codable, Equatable, Hashable, Identifiable, Sendable {
  public var id: String { "\(accountID ?? "none")-\(currency)-\(debitCents)-\(creditCents)" }
  public let accountID: String?
  public let currency: String
  public let debitCents: Int64
  public let creditCents: Int64

  enum CodingKeys: String, CodingKey {
    case accountID = "account_id"
    case currency
    case debitCents = "debit_cents"
    case creditCents = "credit_cents"
  }
}

public struct MonthlyRefundSummaryDTO: Codable, Equatable, Hashable, Identifiable, Sendable {
  public let id: String
  public let orderItemID: String?
  public let paidOn: String?
  public let refundedOn: String
  public let principalBaseCents: Int64
  public let matchStatus: String
  public let reconcileStatus: String

  enum CodingKeys: String, CodingKey {
    case id
    case orderItemID = "order_item_id"
    case paidOn = "paid_on"
    case refundedOn = "refunded_on"
    case principalBaseCents = "principal_base_cents"
    case matchStatus = "match_status"
    case reconcileStatus = "reconcile_status"
  }
}

public struct MonthlySourceChangeDTO: Codable, Equatable, Hashable, Identifiable, Sendable {
  public let id: String
  public let originalID: String?
  public let importBatchID: String?
  public let disposition: String
  public let dispositionReason: String?

  enum CodingKeys: String, CodingKey {
    case id, disposition
    case originalID = "original_id"
    case importBatchID = "import_batch_id"
    case dispositionReason = "disposition_reason"
  }
}

public struct MonthlyReportDTO: Codable, Equatable, Sendable {
  public let spaceID: String
  public let month: String
  public let baseCurrency: String
  public let totalNetExpenseBaseCents: Int64
  public let totalIncomeBaseCents: Int64
  public let walletCovered: Bool
  public let pending: Bool
  public let bankBalanced: Bool
  public let sources: [MonthlySourceCoverageDTO]
  public let balances: [MonthlyBankBalanceDTO]
  public let unassigned: [MonthlyUnassignedFlowDTO]
  public let refunds: [MonthlyRefundSummaryDTO]
  public let sourceChanges: [MonthlySourceChangeDTO]

  enum CodingKeys: String, CodingKey {
    case spaceID = "space_id"
    case month, pending, sources, balances, unassigned, refunds
    case baseCurrency = "base_currency"
    case totalNetExpenseBaseCents = "total_net_expense_base_cents"
    case totalIncomeBaseCents = "total_income_base_cents"
    case walletCovered = "wallet_covered"
    case bankBalanced = "bank_balanced"
    case sourceChanges = "source_changes"
  }

  public init(
    spaceID: String,
    month: String,
    baseCurrency: String,
    totalNetExpenseBaseCents: Int64,
    totalIncomeBaseCents: Int64,
    walletCovered: Bool,
    pending: Bool,
    bankBalanced: Bool,
    sources: [MonthlySourceCoverageDTO] = [],
    balances: [MonthlyBankBalanceDTO] = [],
    unassigned: [MonthlyUnassignedFlowDTO] = [],
    refunds: [MonthlyRefundSummaryDTO] = [],
    sourceChanges: [MonthlySourceChangeDTO] = []
  ) {
    self.spaceID = spaceID
    self.month = month
    self.baseCurrency = baseCurrency
    self.totalNetExpenseBaseCents = totalNetExpenseBaseCents
    self.totalIncomeBaseCents = totalIncomeBaseCents
    self.walletCovered = walletCovered
    self.pending = pending
    self.bankBalanced = bankBalanced
    self.sources = sources
    self.balances = balances
    self.unassigned = unassigned
    self.refunds = refunds
    self.sourceChanges = sourceChanges
  }
}

public struct MonthlyVersionSummaryDTO: Codable, Equatable, Hashable, Identifiable, Sendable {
  public var id: Int { version }
  public let version: Int
  public let confirmedAt: String
  public let confirmedBy: String
  public let confirmedByName: String?
  public let previewHash: String

  enum CodingKeys: String, CodingKey {
    case version
    case confirmedAt = "confirmed_at"
    case confirmedBy = "confirmed_by"
    case confirmedByName = "confirmed_by_name"
    case previewHash = "preview_hash"
  }
}

public struct MonthlyHistoryResponse: Codable, Equatable, Sendable {
  public let versions: [MonthlyVersionSummaryDTO]
}

public struct MonthlySnapshotDTO: Codable, Equatable, Sendable {
  public let version: Int
  public let confirmedAt: String
  public let confirmedBy: String
  public let confirmedByName: String?
  public let previewHash: String
  public let report: MonthlyReportDTO

  enum CodingKeys: String, CodingKey {
    case version, report
    case confirmedAt = "confirmed_at"
    case confirmedBy = "confirmed_by"
    case confirmedByName = "confirmed_by_name"
    case previewHash = "preview_hash"
  }
}

public struct MonthlyPreviewResponse: Codable, Equatable, Sendable {
  public let before: MonthlySnapshotDTO?
  public let after: MonthlyReportDTO
  public let previewHash: String
  public let expenseDeltaBaseCents: Int64?

  enum CodingKeys: String, CodingKey {
    case before, after
    case previewHash = "preview_hash"
    case expenseDeltaBaseCents = "expense_delta_base_cents"
  }

  public init(
    before: MonthlySnapshotDTO? = nil,
    after: MonthlyReportDTO,
    previewHash: String,
    expenseDeltaBaseCents: Int64? = nil
  ) {
    self.before = before
    self.after = after
    self.previewHash = previewHash
    self.expenseDeltaBaseCents = expenseDeltaBaseCents
  }
}

public struct MonthlyConfirmResponse: Codable, Equatable, Sendable {
  public let before: MonthlySnapshotDTO?
  public let after: MonthlyReportDTO
  public let previewHash: String
  public let expenseDeltaBaseCents: Int64?
  public let version: Int
  public let confirmedBy: String
  public let confirmedByName: String?
  public let confirmedAt: String

  enum CodingKeys: String, CodingKey {
    case before, after, version
    case previewHash = "preview_hash"
    case expenseDeltaBaseCents = "expense_delta_base_cents"
    case confirmedBy = "confirmed_by"
    case confirmedByName = "confirmed_by_name"
    case confirmedAt = "confirmed_at"
  }
}

public struct MonthlyEvidenceRequest: Encodable, Sendable {
  public let sources: [SourceControlInputDTO]
  public let statements: [StatementEvidenceInputDTO]

  public init(sources: [SourceControlInputDTO], statements: [StatementEvidenceInputDTO]) {
    self.sources = sources
    self.statements = statements
  }
}

public struct MonthlyConfirmRequest: Encodable, Sendable {
  public let sources: [SourceControlInputDTO]
  public let statements: [StatementEvidenceInputDTO]
  public let previewHash: String

  enum CodingKeys: String, CodingKey {
    case sources, statements
    case previewHash = "preview_hash"
  }

  public init(sources: [SourceControlInputDTO], statements: [StatementEvidenceInputDTO], previewHash: String) {
    self.sources = sources
    self.statements = statements
    self.previewHash = previewHash
  }
}
