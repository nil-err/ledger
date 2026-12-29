import Foundation

public enum ReimbursementStatus: String, Codable, CaseIterable, Identifiable, Sendable {
  case draft
  case submitted
  case paid
  case cancelled

  public var id: String { rawValue }

  public var label: String {
    switch self {
    case .draft: return "草稿"
    case .submitted: return "已提交"
    case .paid: return "已打款"
    case .cancelled: return "已取消"
    }
  }
}

public struct ReimbursementItemDTO: Codable, Equatable, Hashable, Identifiable, Sendable {
  public let id: String
  public let reimbursementID: String
  public let orderItemID: String
  public let orderItemTitle: String
  public let merchantName: String
  public let paidOn: String
  public let allocatedBaseCents: Int64
  public let refundedPrincipalBaseCents: Int64
  public let postRefundBaseCents: Int64
  public let claimedBaseCents: Int64
  public let reimbursedBaseCents: Int64
  public let returnedBaseCents: Int64
  public let unpaidBaseCents: Int64
  public let overReimbursedBaseCents: Int64
  public let createdAt: String
  public let updatedAt: String

  enum CodingKeys: String, CodingKey {
    case id
    case reimbursementID = "reimbursement_id"
    case orderItemID = "order_item_id"
    case orderItemTitle = "order_item_title"
    case merchantName = "merchant_name"
    case paidOn = "paid_on"
    case allocatedBaseCents = "allocated_base_cents"
    case refundedPrincipalBaseCents = "refunded_principal_base_cents"
    case postRefundBaseCents = "post_refund_base_cents"
    case claimedBaseCents = "claimed_base_cents"
    case reimbursedBaseCents = "reimbursed_base_cents"
    case returnedBaseCents = "returned_base_cents"
    case unpaidBaseCents = "unpaid_base_cents"
    case overReimbursedBaseCents = "over_reimbursed_base_cents"
    case createdAt = "created_at"
    case updatedAt = "updated_at"
  }
}

public struct ReimbursementPayoutDTO: Codable, Equatable, Hashable, Identifiable, Sendable {
  public let id: String
  public let reimbursementID: String
  public let orderItemID: String
  public let orderItemTitle: String
  public let payoutBaseCents: Int64
  public let reimbursedAccountID: String?
  public let reimbursedAccountName: String?
  public let paidOn: String
  public let note: String?
  public let createdByUserID: String
  public let createdAt: String

  enum CodingKeys: String, CodingKey {
    case id, note
    case reimbursementID = "reimbursement_id"
    case orderItemID = "order_item_id"
    case orderItemTitle = "order_item_title"
    case payoutBaseCents = "payout_base_cents"
    case reimbursedAccountID = "reimbursed_account_id"
    case reimbursedAccountName = "reimbursed_account_name"
    case paidOn = "paid_on"
    case createdByUserID = "created_by_user_id"
    case createdAt = "created_at"
  }
}

public struct ReimbursementCashReturnDTO: Codable, Equatable, Hashable, Identifiable, Sendable {
  public let id: String
  public let reimbursementID: String
  public let orderItemID: String
  public let orderItemTitle: String
  public let amountBaseCents: Int64
  public let returnAccountID: String?
  public let returnAccountName: String?
  public let returnedOn: String
  public let note: String?
  public let createdByUserID: String
  public let createdAt: String

  enum CodingKeys: String, CodingKey {
    case id, note
    case reimbursementID = "reimbursement_id"
    case orderItemID = "order_item_id"
    case orderItemTitle = "order_item_title"
    case amountBaseCents = "amount_base_cents"
    case returnAccountID = "return_account_id"
    case returnAccountName = "return_account_name"
    case returnedOn = "returned_on"
    case createdByUserID = "created_by_user_id"
    case createdAt = "created_at"
  }
}

public struct ReimbursementDTO: Codable, Equatable, Hashable, Identifiable, Sendable {
  public let id: String
  public let spaceID: String
  public let claimantUserID: String
  public let claimantDisplayName: String
  public let title: String
  public let status: ReimbursementStatus
  public let claimExcessFlagged: Bool
  public let submittedAt: String?
  public let paidAt: String?
  public let cancelledAt: String?
  public let overReimbursedBaseCents: Int64
  public let version: Int
  public let note: String?
  public let createdAt: String
  public let updatedAt: String
  public let totalClaimedBaseCents: Int64
  public let totalReimbursedBaseCents: Int64
  public let totalReturnedBaseCents: Int64
  public let totalUnpaidBaseCents: Int64
  public let items: [ReimbursementItemDTO]
  public let payouts: [ReimbursementPayoutDTO]
  public let cashReturns: [ReimbursementCashReturnDTO]

  enum CodingKeys: String, CodingKey {
    case id, title, status, version, note, items, payouts
    case spaceID = "space_id"
    case claimantUserID = "claimant_user_id"
    case claimantDisplayName = "claimant_display_name"
    case claimExcessFlagged = "claim_excess_flagged"
    case submittedAt = "submitted_at"
    case paidAt = "paid_at"
    case cancelledAt = "cancelled_at"
    case overReimbursedBaseCents = "over_reimbursed_base_cents"
    case createdAt = "created_at"
    case updatedAt = "updated_at"
    case totalClaimedBaseCents = "total_claimed_base_cents"
    case totalReimbursedBaseCents = "total_reimbursed_base_cents"
    case totalReturnedBaseCents = "total_returned_base_cents"
    case totalUnpaidBaseCents = "total_unpaid_base_cents"
    case cashReturns = "cash_returns"
  }

  public init(
    id: String,
    spaceID: String,
    claimantUserID: String,
    claimantDisplayName: String,
    title: String,
    status: ReimbursementStatus,
    claimExcessFlagged: Bool = false,
    submittedAt: String? = nil,
    paidAt: String? = nil,
    cancelledAt: String? = nil,
    overReimbursedBaseCents: Int64 = 0,
    version: Int = 1,
    note: String? = nil,
    createdAt: String = "2026-12-30T00:00:00.000Z",
    updatedAt: String = "2026-12-30T00:00:00.000Z",
    totalClaimedBaseCents: Int64 = 0,
    totalReimbursedBaseCents: Int64 = 0,
    totalReturnedBaseCents: Int64 = 0,
    totalUnpaidBaseCents: Int64 = 0,
    items: [ReimbursementItemDTO] = [],
    payouts: [ReimbursementPayoutDTO] = [],
    cashReturns: [ReimbursementCashReturnDTO] = []
  ) {
    self.id = id
    self.spaceID = spaceID
    self.claimantUserID = claimantUserID
    self.claimantDisplayName = claimantDisplayName
    self.title = title
    self.status = status
    self.claimExcessFlagged = claimExcessFlagged
    self.submittedAt = submittedAt
    self.paidAt = paidAt
    self.cancelledAt = cancelledAt
    self.overReimbursedBaseCents = overReimbursedBaseCents
    self.version = version
    self.note = note
    self.createdAt = createdAt
    self.updatedAt = updatedAt
    self.totalClaimedBaseCents = totalClaimedBaseCents
    self.totalReimbursedBaseCents = totalReimbursedBaseCents
    self.totalReturnedBaseCents = totalReturnedBaseCents
    self.totalUnpaidBaseCents = totalUnpaidBaseCents
    self.items = items
    self.payouts = payouts
    self.cashReturns = cashReturns
  }

  /// Pure `Int64` net reimbursed after cash returns.
  public var netReimbursedBaseCents: Int64 {
    max(0, totalReimbursedBaseCents - totalReturnedBaseCents)
  }

  public var hasExcessAlert: Bool {
    claimExcessFlagged || overReimbursedBaseCents > 0
  }
}

public struct ListReimbursementsResponse: Codable, Equatable, Sendable {
  public let spaceID: String
  public let baseCurrency: String
  public let timezone: String
  public let totalCount: Int
  public let limit: Int
  public let offset: Int
  public let hasMore: Bool
  public let reimbursements: [ReimbursementDTO]

  enum CodingKeys: String, CodingKey {
    case spaceID = "space_id"
    case baseCurrency = "base_currency"
    case timezone, limit, offset, reimbursements
    case totalCount = "total_count"
    case hasMore = "has_more"
  }
}

public struct ReimbursementDetailResponse: Codable, Equatable, Sendable {
  public let spaceID: String
  public let reimbursement: ReimbursementDTO

  enum CodingKeys: String, CodingKey {
    case spaceID = "space_id"
    case reimbursement
  }
}

// MARK: - Strict Server Write Payloads (`src/ledger/reimbursements.ts`)

public struct ReimbursementDraftItemInput: Codable, Equatable, Identifiable, Sendable {
  public var id: String { orderItemID }
  public let orderItemID: String
  public let claimedBaseCents: Int64?

  enum CodingKeys: String, CodingKey {
    case orderItemID = "order_item_id"
    case claimedBaseCents = "claimed_base_cents"
  }

  public init(orderItemID: String, claimedBaseCents: Int64? = nil) {
    self.orderItemID = orderItemID
    self.claimedBaseCents = claimedBaseCents
  }
}

public struct CreateReimbursementRequest: Encodable, Sendable {
  public let title: String
  public let note: String?
  public let items: [ReimbursementDraftItemInput]

  public init(title: String, note: String? = nil, items: [ReimbursementDraftItemInput]) {
    self.title = title
    self.note = note
    self.items = items
  }
}

public struct UpdateReimbursementRequest: Encodable, Sendable {
  public let title: String?
  public let note: String?
  public let items: [ReimbursementDraftItemInput]?
  public let expectedVersion: Int?

  enum CodingKeys: String, CodingKey {
    case title, note, items
    case expectedVersion = "expected_version"
  }

  public init(
    title: String? = nil,
    note: String? = nil,
    items: [ReimbursementDraftItemInput]? = nil,
    expectedVersion: Int? = nil
  ) {
    self.title = title
    self.note = note
    self.items = items
    self.expectedVersion = expectedVersion
  }
}

public struct ReimbursementVersionRequest: Encodable, Sendable {
  public let expectedVersion: Int

  enum CodingKeys: String, CodingKey {
    case expectedVersion = "expected_version"
  }

  public init(expectedVersion: Int) {
    self.expectedVersion = expectedVersion
  }
}

public struct RecordReimbursementPayoutRequest: Encodable, Sendable {
  public let idempotencyKey: String
  public let orderItemID: String?
  public let payoutBaseCents: Int64?
  public let reimbursedAccountID: String?
  public let paidOn: String?
  public let note: String?
  public let expectedVersion: Int?

  enum CodingKeys: String, CodingKey {
    case note
    case idempotencyKey = "idempotency_key"
    case orderItemID = "order_item_id"
    case payoutBaseCents = "payout_base_cents"
    case reimbursedAccountID = "reimbursed_account_id"
    case paidOn = "paid_on"
    case expectedVersion = "expected_version"
  }

  public init(
    idempotencyKey: String,
    orderItemID: String? = nil,
    payoutBaseCents: Int64? = nil,
    reimbursedAccountID: String? = nil,
    paidOn: String? = nil,
    note: String? = nil,
    expectedVersion: Int? = nil
  ) {
    self.idempotencyKey = idempotencyKey
    self.orderItemID = orderItemID
    self.payoutBaseCents = payoutBaseCents
    self.reimbursedAccountID = reimbursedAccountID
    self.paidOn = paidOn
    self.note = note
    self.expectedVersion = expectedVersion
  }
}

public struct RecordReimbursementCashReturnRequest: Encodable, Sendable {
  public let orderItemID: String
  public let amountBaseCents: Int64
  public let returnAccountID: String?
  public let returnedOn: String?
  public let note: String?
  public let expectedVersion: Int?

  enum CodingKeys: String, CodingKey {
    case note
    case orderItemID = "order_item_id"
    case amountBaseCents = "amount_base_cents"
    case returnAccountID = "return_account_id"
    case returnedOn = "returned_on"
    case expectedVersion = "expected_version"
  }

  public init(
    orderItemID: String,
    amountBaseCents: Int64,
    returnAccountID: String? = nil,
    returnedOn: String? = nil,
    note: String? = nil,
    expectedVersion: Int? = nil
  ) {
    self.orderItemID = orderItemID
    self.amountBaseCents = amountBaseCents
    self.returnAccountID = returnAccountID
    self.returnedOn = returnedOn
    self.note = note
    self.expectedVersion = expectedVersion
  }
}
