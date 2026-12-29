import Foundation

public enum ReviewQueueFilterKind: String, CaseIterable, Identifiable, Sendable {
  case all
  case payments
  case orderItems = "order_items"
  case refunds
  case incomes
  case sourceConflicts = "source_conflicts"
  case reimbursements

  public var id: String { rawValue }

  public var label: String {
    switch self {
    case .all: return "全部"
    case .payments: return "待补账户"
    case .orderItems: return "消费明细"
    case .refunds: return "待核退款"
    case .incomes: return "待核收入"
    case .sourceConflicts: return "来源冲突"
    case .reimbursements: return "报销预警"
    }
  }
}

public struct ReviewQueueOrderItemDTO: Codable, Equatable, Hashable, Identifiable, Sendable {
  public var id: String { orderItemID }
  public let orderItemID: String
  public let orderID: String
  public let paymentID: String
  public let paymentVersion: Int
  public let merchantName: String
  public let title: String
  public let categoryID: String
  public let categoryName: String
  public let parentCategoryID: String?
  public let parentCategoryName: String?
  public let accountingType: AccountingType
  public let quantity: Int
  public let orderCurrency: String
  public let paymentCurrency: String
  public let baseCurrency: String
  public let grossOrderCents: Int64
  public let allocatedOrderCents: Int64
  public let allocatedPaymentCents: Int64
  public let allocatedBaseCents: Int64
  public let refundBasisAnchorOrderCents: Int64
  public let refundBasisAnchorBaseCents: Int64
  public let refundedOrderCents: Int64
  public let refundedPrincipalBaseCents: Int64
  public let allocationFrozen: Bool
  public let isEstimated: Bool
  public let reconcileStatus: QueryReconcileStatus
  public let paidOn: String
  public let orderedOn: String
  public let note: String?
  public let reconcileNote: String?
  public let reasons: [String]
  public let reasonLabels: [String]
  public let recommendedActions: [String]
  public let sourceAccountIDs: [String]?

  enum CodingKeys: String, CodingKey {
    case orderItemID = "order_item_id"
    case orderID = "order_id"
    case paymentID = "payment_id"
    case paymentVersion = "payment_version"
    case merchantName = "merchant_name"
    case title
    case categoryID = "category_id"
    case categoryName = "category_name"
    case parentCategoryID = "parent_category_id"
    case parentCategoryName = "parent_category_name"
    case accountingType = "accounting_type"
    case quantity
    case orderCurrency = "order_currency"
    case paymentCurrency = "payment_currency"
    case baseCurrency = "base_currency"
    case grossOrderCents = "gross_order_cents"
    case allocatedOrderCents = "allocated_order_cents"
    case allocatedPaymentCents = "allocated_payment_cents"
    case allocatedBaseCents = "allocated_base_cents"
    case refundBasisAnchorOrderCents = "refund_basis_anchor_order_cents"
    case refundBasisAnchorBaseCents = "refund_basis_anchor_base_cents"
    case refundedOrderCents = "refunded_order_cents"
    case refundedPrincipalBaseCents = "refunded_principal_base_cents"
    case allocationFrozen = "allocation_frozen"
    case isEstimated = "is_estimated"
    case reconcileStatus = "reconcile_status"
    case paidOn = "paid_on"
    case orderedOn = "ordered_on"
    case note
    case reconcileNote = "reconcile_note"
    case reasons
    case reasonLabels = "reason_labels"
    case recommendedActions = "recommended_actions"
    case sourceAccountIDs = "source_account_ids"
  }

  public var categoryDisplayPath: String {
    if let parentCategoryName, !parentCategoryName.isEmpty {
      return "\(parentCategoryName) / \(categoryName)"
    }
    return categoryName
  }
}

public struct ReviewQueuePaymentItemSummaryDTO: Codable, Equatable, Hashable, Identifiable, Sendable {
  public var id: String { orderItemID }
  public let orderItemID: String
  public let orderID: String
  public let merchantName: String
  public let title: String
  public let categoryID: String
  public let categoryName: String
  public let accountingType: AccountingType
  public let orderCurrency: String
  public let allocatedOrderCents: Int64
  public let allocatedPaymentCents: Int64
  public let allocatedBaseCents: Int64
  public let refundedOrderCents: Int64
  public let refundedPrincipalBaseCents: Int64
  public let allocationFrozen: Bool
  public let isEstimated: Bool
  public let reconcileStatus: QueryReconcileStatus

  enum CodingKeys: String, CodingKey {
    case orderItemID = "order_item_id"
    case orderID = "order_id"
    case merchantName = "merchant_name"
    case title
    case categoryID = "category_id"
    case categoryName = "category_name"
    case accountingType = "accounting_type"
    case orderCurrency = "order_currency"
    case allocatedOrderCents = "allocated_order_cents"
    case allocatedPaymentCents = "allocated_payment_cents"
    case allocatedBaseCents = "allocated_base_cents"
    case refundedOrderCents = "refunded_order_cents"
    case refundedPrincipalBaseCents = "refunded_principal_base_cents"
    case allocationFrozen = "allocation_frozen"
    case isEstimated = "is_estimated"
    case reconcileStatus = "reconcile_status"
  }
}

public struct ReviewQueuePaymentDTO: Codable, Equatable, Hashable, Identifiable, Sendable {
  public var id: String { paymentID }
  public let paymentID: String
  public let version: Int
  public let paidOn: String
  public let paidAt: String
  public let fundingAccountID: String?
  public let fundingAccountName: String?
  public let channelAccountID: String?
  public let channelAccountName: String?
  public let externalPaymentNo: String?
  public let currency: String
  public let baseCurrency: String
  public let amountCents: Int64
  public let baseAmountCents: Int64
  public let platformDiscountCents: Int64
  public let platformFeeCents: Int64
  public let expectedPaymentCents: Int64
  public let itemsAllocatedPaymentCents: Int64
  public let itemsAllocatedBaseCents: Int64
  public let paymentDiffCents: Int64
  public let baseDiffCents: Int64
  public let expectedPaymentDiffCents: Int64
  public let orderCount: Int
  public let estimatedItemCount: Int
  public let frozenItemCount: Int
  public let canConfirmReconciled: Bool
  public let reconcileStatus: QueryReconcileStatus
  public let reconcileNote: String?
  public let reasons: [String]
  public let reasonLabels: [String]
  public let items: [ReviewQueuePaymentItemSummaryDTO]
  public let paymentLegs: [PaymentLegDTO]?
  public let sourceAccountIDs: [String]?

  enum CodingKeys: String, CodingKey {
    case paymentID = "payment_id"
    case version
    case paidOn = "paid_on"
    case paidAt = "paid_at"
    case fundingAccountID = "funding_account_id"
    case fundingAccountName = "funding_account_name"
    case channelAccountID = "channel_account_id"
    case channelAccountName = "channel_account_name"
    case externalPaymentNo = "external_payment_no"
    case currency
    case baseCurrency = "base_currency"
    case amountCents = "amount_cents"
    case baseAmountCents = "base_amount_cents"
    case platformDiscountCents = "platform_discount_cents"
    case platformFeeCents = "platform_fee_cents"
    case expectedPaymentCents = "expected_payment_cents"
    case itemsAllocatedPaymentCents = "items_allocated_payment_cents"
    case itemsAllocatedBaseCents = "items_allocated_base_cents"
    case paymentDiffCents = "payment_diff_cents"
    case baseDiffCents = "base_diff_cents"
    case expectedPaymentDiffCents = "expected_payment_diff_cents"
    case orderCount = "order_count"
    case estimatedItemCount = "estimated_item_count"
    case frozenItemCount = "frozen_item_count"
    case canConfirmReconciled = "can_confirm_reconciled"
    case reconcileStatus = "reconcile_status"
    case reconcileNote = "reconcile_note"
    case reasons
    case reasonLabels = "reason_labels"
    case items
    case paymentLegs = "payment_legs"
    case sourceAccountIDs = "source_account_ids"
  }

  public var isMissingFundingOnly: Bool {
    reasons == ["missing_funding_account"]
      && paymentDiffCents == 0
      && baseDiffCents == 0
      && expectedPaymentDiffCents == 0
      && estimatedItemCount == 0
      && frozenItemCount == 0
      && amountCents > 0
  }

  public var primaryTitle: String {
    if let first = items.first {
      return items.count > 1 ? "\(first.title) 等 \(items.count) 项" : first.title
    }
    return channelAccountName ?? "待核付款"
  }
}

public struct ReviewQueueRefundDTO: Codable, Equatable, Hashable, Identifiable, Sendable {
  public let id: String
  public let spaceID: String?
  public let orderItemID: String?
  public let candidateOrderItemID: String?
  public let matchStatus: String
  public let reconcileStatus: QueryReconcileStatus
  public let reconcileNote: String?
  public let version: Int
  public let currency: String
  public let amountCents: Int64
  public let baseAmountCents: Int64
  public let principalBaseCents: Int64?
  public let refundedOn: String
  public let counterpartyName: String?
  public let channelAccountID: String?
  public let destinationAccountID: String?
  public let note: String?
  public let candidateTitle: String?
  public let candidateMerchantName: String?
  public let candidateCurrency: String?
  public let candidateAllocatedOrderCents: Int64?
  public let sourceAccountIDs: [String]?

  enum CodingKeys: String, CodingKey {
    case id
    case spaceID = "space_id"
    case orderItemID = "order_item_id"
    case candidateOrderItemID = "candidate_order_item_id"
    case matchStatus = "match_status"
    case reconcileStatus = "reconcile_status"
    case reconcileNote = "reconcile_note"
    case version
    case currency
    case amountCents = "amount_cents"
    case baseAmountCents = "base_amount_cents"
    case principalBaseCents = "principal_base_cents"
    case refundedOn = "refunded_on"
    case counterpartyName = "counterparty_name"
    case channelAccountID = "channel_account_id"
    case destinationAccountID = "destination_account_id"
    case note
    case candidateTitle = "candidate_title"
    case candidateMerchantName = "candidate_merchant_name"
    case candidateCurrency = "candidate_currency"
    case candidateAllocatedOrderCents = "candidate_allocated_order_cents"
    case sourceAccountIDs = "source_account_ids"
  }
}

public struct ReviewQueueIncomeDTO: Codable, Equatable, Hashable, Identifiable, Sendable {
  public let id: String
  public let spaceID: String?
  public let incomeType: String
  public let categoryID: String
  public let categoryName: String
  public let parentCategoryName: String?
  public let channelAccountID: String?
  public let destinationAccountID: String?
  public let beneficiaryID: String?
  public let counterpartyName: String?
  public let title: String?
  public let currency: String
  public let amountCents: Int64
  public let baseAmountCents: Int64
  public let receivedOn: String
  public let reconcileStatus: QueryReconcileStatus
  public let reconcileNote: String?
  public let note: String?
  public let version: Int
  public let sourceAccountIDs: [String]?

  enum CodingKeys: String, CodingKey {
    case id
    case spaceID = "space_id"
    case incomeType = "income_type"
    case categoryID = "category_id"
    case categoryName = "category_name"
    case parentCategoryName = "parent_category_name"
    case channelAccountID = "channel_account_id"
    case destinationAccountID = "destination_account_id"
    case beneficiaryID = "beneficiary_id"
    case counterpartyName = "counterparty_name"
    case title
    case currency
    case amountCents = "amount_cents"
    case baseAmountCents = "base_amount_cents"
    case receivedOn = "received_on"
    case reconcileStatus = "reconcile_status"
    case reconcileNote = "reconcile_note"
    case note
    case version
    case sourceAccountIDs = "source_account_ids"
  }
}

public struct FrozenItemBriefDTO: Codable, Equatable, Hashable, Identifiable, Sendable {
  public let id: String
  public let title: String
}

public struct SourceConflictTargetDTO: Codable, Equatable, Hashable, Sendable {
  public let role: String?
  public let paymentID: String?
  public let orderID: String?
  public let orderItemID: String?
  public let refundID: String?
  public let transferID: String?
  public let incomeID: String?
  public let paymentVersion: Int?
  public let paymentAmountCents: Int64?
  public let frozenItems: [FrozenItemBriefDTO]?

  enum CodingKeys: String, CodingKey {
    case role
    case paymentID = "payment_id"
    case orderID = "order_id"
    case orderItemID = "order_item_id"
    case refundID = "refund_id"
    case transferID = "transfer_id"
    case incomeID = "income_id"
    case paymentVersion = "payment_version"
    case paymentAmountCents = "payment_amount_cents"
    case frozenItems = "frozen_items"
  }
}

public struct ReviewQueueSourceConflictDTO: Codable, Equatable, Hashable, Identifiable, Sendable {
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
  public let disposition: String
  public let dispositionReason: String?
  public let version: Int
  public let batchStatus: String?
  public let targets: [SourceConflictTargetDTO]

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
    case batchStatus = "batch_status"
    case targets
  }

  public var primaryPaymentTarget: SourceConflictTargetDTO? {
    targets.first(where: { $0.paymentID != nil })
  }

  public var canApplyIncoming: Bool {
    batchStatus == "committed" && primaryPaymentTarget?.paymentVersion != nil
  }
}

public struct ReviewQueueReimbursementItemDTO: Codable, Equatable, Hashable, Identifiable, Sendable {
  public var id: String { orderItemID }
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
  public let overReimbursedBaseCents: Int64
  public let maxClaimableBaseCents: Int64

  enum CodingKeys: String, CodingKey {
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
    case overReimbursedBaseCents = "over_reimbursed_base_cents"
    case maxClaimableBaseCents = "max_claimable_base_cents"
  }
}

public struct ReviewQueueReimbursementDTO: Codable, Equatable, Hashable, Identifiable, Sendable {
  public var id: String { reimbursementID }
  public let reimbursementID: String
  public let title: String
  public let status: String
  public let version: Int
  public let claimantUserID: String
  public let claimantDisplayName: String
  public let baseCurrency: String
  public let claimExcessFlagged: Bool
  public let overReimbursedBaseCents: Int64
  public let totalClaimedBaseCents: Int64
  public let totalReimbursedBaseCents: Int64
  public let alertKind: String
  public let guidance: String
  public let recommendedAction: String
  public let items: [ReviewQueueReimbursementItemDTO]

  enum CodingKeys: String, CodingKey {
    case reimbursementID = "reimbursement_id"
    case title
    case status
    case version
    case claimantUserID = "claimant_user_id"
    case claimantDisplayName = "claimant_display_name"
    case baseCurrency = "base_currency"
    case claimExcessFlagged = "claim_excess_flagged"
    case overReimbursedBaseCents = "over_reimbursed_base_cents"
    case totalClaimedBaseCents = "total_claimed_base_cents"
    case totalReimbursedBaseCents = "total_reimbursed_base_cents"
    case alertKind = "alert_kind"
    case guidance
    case recommendedAction = "recommended_action"
    case items
  }
}

public struct ReviewQueueDetailedCountsDTO: Codable, Equatable, Sendable {
  public let orderItems: Int
  public let payments: Int
  public let reimbursements: Int
  public let refunds: Int?
  public let incomes: Int?
  public let sourceConflicts: Int?
  public let estimatedItems: Int?
  public let frozenItems: Int?

  enum CodingKeys: String, CodingKey {
    case orderItems = "order_items"
    case payments
    case reimbursements
    case refunds
    case incomes
    case sourceConflicts = "source_conflicts"
    case estimatedItems = "estimated_items"
    case frozenItems = "frozen_items"
  }

  public init(
    orderItems: Int = 0,
    payments: Int = 0,
    reimbursements: Int = 0,
    refunds: Int? = nil,
    incomes: Int? = nil,
    sourceConflicts: Int? = nil,
    estimatedItems: Int? = nil,
    frozenItems: Int? = nil
  ) {
    self.orderItems = orderItems
    self.payments = payments
    self.reimbursements = reimbursements
    self.refunds = refunds
    self.incomes = incomes
    self.sourceConflicts = sourceConflicts
    self.estimatedItems = estimatedItems
    self.frozenItems = frozenItems
  }

  public func toCountBreakdown() -> ReviewQueueCountsBreakdown {
    ReviewQueueCountsBreakdown(
      orderItems: orderItems,
      payments: payments,
      reimbursements: reimbursements,
      refunds: refunds ?? 0,
      incomes: incomes ?? 0,
      sourceConflicts: sourceConflicts ?? 0
    )
  }
}

public struct ReviewQueueResponse: Codable, Equatable, Sendable {
  public let spaceID: String
  public let baseCurrency: String
  public let timezone: String
  public let totalCount: Int
  public let counts: ReviewQueueDetailedCountsDTO
  public let orderItems: [ReviewQueueOrderItemDTO]
  public let payments: [ReviewQueuePaymentDTO]
  public let reimbursements: [ReviewQueueReimbursementDTO]
  public let refunds: [ReviewQueueRefundDTO]?
  public let incomes: [ReviewQueueIncomeDTO]?
  public let sourceConflicts: [ReviewQueueSourceConflictDTO]?

  enum CodingKeys: String, CodingKey {
    case spaceID = "space_id"
    case baseCurrency = "base_currency"
    case timezone
    case totalCount = "total_count"
    case counts
    case orderItems = "order_items"
    case payments
    case reimbursements
    case refunds
    case incomes
    case sourceConflicts = "source_conflicts"
  }

  public init(
    spaceID: String,
    baseCurrency: String,
    timezone: String,
    totalCount: Int,
    counts: ReviewQueueDetailedCountsDTO,
    orderItems: [ReviewQueueOrderItemDTO] = [],
    payments: [ReviewQueuePaymentDTO] = [],
    reimbursements: [ReviewQueueReimbursementDTO] = [],
    refunds: [ReviewQueueRefundDTO]? = [],
    incomes: [ReviewQueueIncomeDTO]? = [],
    sourceConflicts: [ReviewQueueSourceConflictDTO]? = []
  ) {
    self.spaceID = spaceID
    self.baseCurrency = baseCurrency
    self.timezone = timezone
    self.totalCount = totalCount
    self.counts = counts
    self.orderItems = orderItems
    self.payments = payments
    self.reimbursements = reimbursements
    self.refunds = refunds
    self.incomes = incomes
    self.sourceConflicts = sourceConflicts
  }
}

public struct RefundTargetDTO: Codable, Equatable, Sendable {
  public let spaceID: String
  public let id: String
  public let title: String
  public let merchantName: String
  public let currency: String
  public let paidOn: String
  public let paymentVersion: Int
  public let remainingCents: Int64

  enum CodingKeys: String, CodingKey {
    case spaceID = "space_id"
    case id
    case title
    case merchantName = "merchant_name"
    case currency
    case paidOn = "paid_on"
    case paymentVersion = "payment_version"
    case remainingCents = "remaining_cents"
  }
}

// MARK: - Review Write Payloads (Strict Server Key Whitelists)

public struct PaymentRowVersionRef: Codable, Equatable, Sendable {
  public let id: String
  public let version: Int

  public init(id: String, version: Int) {
    self.id = id
    self.version = version
  }
}

public struct BatchFundPaymentsRequest: Encodable, Sendable {
  public let action = "fund"
  public let rows: [PaymentRowVersionRef]
  public let accountID: String
  public let remember: Bool

  enum CodingKeys: String, CodingKey {
    case action, rows, remember
    case accountID = "account_id"
  }

  public init(rows: [PaymentRowVersionRef], accountID: String, remember: Bool) {
    self.rows = rows
    self.accountID = accountID
    self.remember = remember
  }
}

public struct ConfirmRefundReviewRequest: Encodable, Sendable {
  public let action: String
  public let refundID: String
  public let expectedVersion: Int
  public let orderItemID: String?
  public let expectedPaymentVersion: Int?
  public let idempotencyKey: String?

  enum CodingKeys: String, CodingKey {
    case action
    case refundID = "refund_id"
    case expectedVersion = "expected_version"
    case orderItemID = "order_item_id"
    case expectedPaymentVersion = "expected_payment_version"
    case idempotencyKey = "idempotency_key"
  }

  public init(
    action: String,
    refundID: String,
    expectedVersion: Int,
    orderItemID: String? = nil,
    expectedPaymentVersion: Int? = nil,
    idempotencyKey: String? = nil
  ) {
    self.action = action
    self.refundID = refundID
    self.expectedVersion = expectedVersion
    self.orderItemID = orderItemID
    self.expectedPaymentVersion = expectedPaymentVersion
    self.idempotencyKey = idempotencyKey
  }
}

public struct ResolveOrderItemRequest: Encodable, Sendable {
  public let action = "resolve_item"
  public let orderItemID: String
  public let title: String?
  public let categoryID: String?
  public let accountingType: AccountingType?
  public let createFixedAsset: Bool?
  public let consumableID: String?
  public let newConsumableName: String?
  public let idempotencyKey: String?
  public let note: String?
  public let expectedPaymentVersion: Int?

  enum CodingKeys: String, CodingKey {
    case action, title, note
    case orderItemID = "order_item_id"
    case categoryID = "category_id"
    case accountingType = "accounting_type"
    case createFixedAsset = "create_fixed_asset"
    case consumableID = "consumable_id"
    case newConsumableName = "new_consumable_name"
    case idempotencyKey = "idempotency_key"
    case expectedPaymentVersion = "expected_payment_version"
  }

  public init(
    orderItemID: String,
    title: String? = nil,
    categoryID: String? = nil,
    accountingType: AccountingType? = nil,
    createFixedAsset: Bool? = nil,
    consumableID: String? = nil,
    newConsumableName: String? = nil,
    idempotencyKey: String? = nil,
    note: String? = nil,
    expectedPaymentVersion: Int? = nil
  ) {
    self.orderItemID = orderItemID
    self.title = title
    self.categoryID = categoryID
    self.accountingType = accountingType
    self.createFixedAsset = createFixedAsset
    self.consumableID = consumableID
    self.newConsumableName = newConsumableName
    self.idempotencyKey = idempotencyKey
    self.note = note
    self.expectedPaymentVersion = expectedPaymentVersion
  }
}

public struct AdjustFrozenAllocationRequest: Encodable, Sendable {
  public let action = "adjust_frozen_allocation"
  public let orderItemID: String
  public let allocatedOrderCents: Int64?
  public let allocatedPaymentCents: Int64?
  public let allocatedBaseCents: Int64?
  public let reason: String
  public let expectedPaymentVersion: Int?

  enum CodingKeys: String, CodingKey {
    case action, reason
    case orderItemID = "order_item_id"
    case allocatedOrderCents = "allocated_order_cents"
    case allocatedPaymentCents = "allocated_payment_cents"
    case allocatedBaseCents = "allocated_base_cents"
    case expectedPaymentVersion = "expected_payment_version"
  }

  public init(
    orderItemID: String,
    allocatedOrderCents: Int64? = nil,
    allocatedPaymentCents: Int64? = nil,
    allocatedBaseCents: Int64? = nil,
    reason: String,
    expectedPaymentVersion: Int? = nil
  ) {
    self.orderItemID = orderItemID
    self.allocatedOrderCents = allocatedOrderCents
    self.allocatedPaymentCents = allocatedPaymentCents
    self.allocatedBaseCents = allocatedBaseCents
    self.reason = reason
    self.expectedPaymentVersion = expectedPaymentVersion
  }
}

public struct CompletePaymentFundingRequest: Encodable, Sendable {
  public let action = "complete_payment_funding"
  public let paymentID: String
  public let expectedPaymentVersion: Int?
  public let fundingAccountID: String
  public let reconcileNote: String?

  enum CodingKeys: String, CodingKey {
    case action
    case paymentID = "payment_id"
    case expectedPaymentVersion = "expected_payment_version"
    case fundingAccountID = "funding_account_id"
    case reconcileNote = "reconcile_note"
  }

  public init(
    paymentID: String,
    expectedPaymentVersion: Int? = nil,
    fundingAccountID: String,
    reconcileNote: String? = nil
  ) {
    self.paymentID = paymentID
    self.expectedPaymentVersion = expectedPaymentVersion
    self.fundingAccountID = fundingAccountID
    self.reconcileNote = reconcileNote
  }
}

public struct ConfirmPaymentReconciledRequest: Encodable, Sendable {
  public let action = "confirm_payment_reconciled"
  public let paymentID: String
  public let reason: String
  public let expectedPaymentVersion: Int?

  enum CodingKeys: String, CodingKey {
    case action, reason
    case paymentID = "payment_id"
    case expectedPaymentVersion = "expected_payment_version"
  }

  public init(paymentID: String, reason: String, expectedPaymentVersion: Int? = nil) {
    self.paymentID = paymentID
    self.reason = reason
    self.expectedPaymentVersion = expectedPaymentVersion
  }
}

public struct CompleteIncomeAccountRequest: Encodable, Sendable {
  public let action = "complete_income_account"
  public let incomeID: String
  public let destinationAccountID: String
  public let categoryID: String?
  public let expectedVersion: Int?
  public let reconcileNote: String?

  enum CodingKeys: String, CodingKey {
    case action
    case incomeID = "income_id"
    case destinationAccountID = "destination_account_id"
    case categoryID = "category_id"
    case expectedVersion = "expected_version"
    case reconcileNote = "reconcile_note"
  }

  public init(
    incomeID: String,
    destinationAccountID: String,
    categoryID: String? = nil,
    expectedVersion: Int? = nil,
    reconcileNote: String? = nil
  ) {
    self.incomeID = incomeID
    self.destinationAccountID = destinationAccountID
    self.categoryID = categoryID
    self.expectedVersion = expectedVersion
    self.reconcileNote = reconcileNote
  }
}

public struct ResolveSourceConflictRequest: Encodable, Sendable {
  public let action = "resolve_source_conflict"
  public let sourceRecordID: String
  public let resolution: String
  public let expectedVersion: Int
  public let expectedPaymentVersion: Int?
  public let reason: String?

  enum CodingKeys: String, CodingKey {
    case action, resolution, reason
    case sourceRecordID = "source_record_id"
    case expectedVersion = "expected_version"
    case expectedPaymentVersion = "expected_payment_version"
  }

  public init(
    sourceRecordID: String,
    resolution: String,
    expectedVersion: Int,
    expectedPaymentVersion: Int? = nil,
    reason: String? = nil
  ) {
    self.sourceRecordID = sourceRecordID
    self.resolution = resolution
    self.expectedVersion = expectedVersion
    self.expectedPaymentVersion = expectedPaymentVersion
    self.reason = reason
  }
}
