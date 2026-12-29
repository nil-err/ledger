import Foundation

public enum AccountingType: String, Codable, CaseIterable, Identifiable, Sendable {
  case dailyExpense = "daily_expense"
  case consumablePurchase = "consumable_purchase"
  case assetPurchase = "asset_purchase"
  case reimbursableAdvance = "reimbursable_advance"

  public var id: String { rawValue }

  public var label: String {
    switch self {
    case .dailyExpense: return "日常消费"
    case .consumablePurchase: return "消耗品购置"
    case .assetPurchase: return "固定资产购置"
    case .reimbursableAdvance: return "可报销垫付"
    }
  }

  public var shortBadge: String {
    switch self {
    case .dailyExpense: return "日常"
    case .consumablePurchase: return "消耗品"
    case .assetPurchase: return "固定资产"
    case .reimbursableAdvance: return "可报销"
    }
  }
}

public enum LedgerRecordType: String, Codable, CaseIterable, Identifiable, Sendable {
  case expenses
  case incomes
  case orphanRefunds = "orphan_refunds"

  public var id: String { rawValue }

  public var label: String {
    switch self {
    case .expenses: return "消费明细"
    case .incomes: return "收入流水"
    case .orphanRefunds: return "待核退款"
    }
  }
}

public enum ReimbursementBasis: String, Codable, CaseIterable, Identifiable, Sendable {
  case submittedAndReimbursed = "submitted_and_reimbursed"
  case reimbursedOnly = "reimbursed_only"

  public var id: String { rawValue }

  public var label: String {
    switch self {
    case .submittedAndReimbursed: return "含已提交报销"
    case .reimbursedOnly: return "仅已实收报销"
    }
  }
}

public enum QueryReconcileStatus: String, Codable, Equatable, Sendable {
  case reconciled
  case needsReview = "needs_review"
}

public enum SettlementRole: String, Codable, Equatable, Sendable {
  case `self` = "self"
  case familyCard = "family_card"
  case proxyPay = "proxy_pay"

  public var label: String {
    switch self {
    case .self: return "本人支付"
    case .familyCard: return "亲属卡"
    case .proxyPay: return "代付"
    }
  }
}

public enum DetailStatus: String, Codable, Equatable, Sendable {
  case detailed
  case summaryOnly = "summary_only"
}

public struct PaymentLegDTO: Codable, Equatable, Hashable, Identifiable, Sendable {
  public let legType: String
  public let fundingAccountID: String?
  public let amountCents: Int64
  public let baseAmountCents: Int64?
  public let label: String?

  public var id: String {
    "\(legType)-\(fundingAccountID ?? "none")-\(amountCents)-\(label ?? "")"
  }

  enum CodingKeys: String, CodingKey {
    case legType = "leg_type"
    case fundingAccountID = "funding_account_id"
    case amountCents = "amount_cents"
    case baseAmountCents = "base_amount_cents"
    case label
  }

  public var legTypeLabel: String {
    switch legType {
    case "funding_account": return "自有资金"
    case "channel_promo": return "渠道优惠"
    case "bank_promo": return "银行立减"
    case "prepaid_benefit": return "权益抵扣"
    case "third_party_covered": return "第三方承担"
    default: return legType
    }
  }
}

public struct LedgerRefundDetailDTO: Codable, Equatable, Hashable, Identifiable, Sendable {
  public let id: String
  public let currency: String
  public let amountCents: Int64
  public let principalBaseCents: Int64
  public let baseAmountCents: Int64
  public let fxGainLossBaseCents: Int64
  public let fxRateNum: Int64?
  public let fxRateDen: Int64?
  public let fxSource: String
  public let refundedOn: String
  public let externalRefundNo: String?
  public let note: String?
  public let createdAt: String

  enum CodingKeys: String, CodingKey {
    case id, currency
    case amountCents = "amount_cents"
    case principalBaseCents = "principal_base_cents"
    case baseAmountCents = "base_amount_cents"
    case fxGainLossBaseCents = "fx_gain_loss_base_cents"
    case fxRateNum = "fx_rate_num"
    case fxRateDen = "fx_rate_den"
    case fxSource = "fx_source"
    case refundedOn = "refunded_on"
    case externalRefundNo = "external_refund_no"
    case note
    case createdAt = "created_at"
  }
}

public struct LedgerOrderEmbeddedDTO: Codable, Equatable, Hashable, Sendable {
  public let id: String
  public let merchantName: String
  public let externalOrderNo: String?
  public let currency: String
  public let subtotalCents: Int64
  public let orderDiscountCents: Int64
  public let shippingCents: Int64
  public let allocatedPaymentCents: Int64
  public let allocatedBaseCents: Int64
  public let orderedOn: String
  public let note: String?

  enum CodingKeys: String, CodingKey {
    case id
    case merchantName = "merchant_name"
    case externalOrderNo = "external_order_no"
    case currency
    case subtotalCents = "subtotal_cents"
    case orderDiscountCents = "order_discount_cents"
    case shippingCents = "shipping_cents"
    case allocatedPaymentCents = "allocated_payment_cents"
    case allocatedBaseCents = "allocated_base_cents"
    case orderedOn = "ordered_on"
    case note
  }
}

public struct LedgerPaymentEmbeddedDTO: Codable, Equatable, Hashable, Sendable {
  public let id: String
  public let externalPaymentNo: String?
  public let currency: String
  public let amountCents: Int64
  public let baseAmountCents: Int64
  public let fxRateNum: Int64?
  public let fxRateDen: Int64?
  public let fxSource: String
  public let platformDiscountCents: Int64
  public let platformFeeCents: Int64
  public let paidOn: String
  public let paidAt: String
  public let reconcileNote: String?
  public let version: Int
  public let orderCount: Int

  enum CodingKeys: String, CodingKey {
    case id
    case externalPaymentNo = "external_payment_no"
    case currency
    case amountCents = "amount_cents"
    case baseAmountCents = "base_amount_cents"
    case fxRateNum = "fx_rate_num"
    case fxRateDen = "fx_rate_den"
    case fxSource = "fx_source"
    case platformDiscountCents = "platform_discount_cents"
    case platformFeeCents = "platform_fee_cents"
    case paidOn = "paid_on"
    case paidAt = "paid_at"
    case reconcileNote = "reconcile_note"
    case version
    case orderCount = "order_count"
  }
}

public struct LedgerItemDTO: Codable, Equatable, Hashable, Identifiable, Sendable {
  public let id: String
  public let spaceID: String?
  public let orderID: String
  public let paymentID: String
  public let settlementRole: SettlementRole?
  public let detailStatus: DetailStatus?
  public let promoUnsplit: Bool?
  public let beneficiaryID: String?
  public let paymentLegs: [PaymentLegDTO]?
  public let title: String
  public let merchantName: String
  public let categoryID: String
  public let categoryName: String
  public let categoryLevel: Int
  public let parentCategoryID: String?
  public let parentCategoryName: String?
  public let accountingType: AccountingType
  public let quantity: Int
  public let paidOn: String
  public let paidAt: String
  public let orderedOn: String
  public let fundingAccountID: String?
  public let fundingAccountName: String?
  public let fundingSubtype: String?
  public let channelAccountID: String?
  public let channelAccountName: String?
  public let payerUserID: String?
  public let payerDisplayName: String?
  public let orderCurrency: String
  public let paymentCurrency: String
  public let baseCurrency: String
  public let grossOrderCents: Int64
  public let allocatedDiscountCents: Int64
  public let allocatedShippingCents: Int64
  public let allocatedOrderCents: Int64
  public let allocatedPaymentCents: Int64
  public let allocatedBaseCents: Int64
  public let refundedOrderCents: Int64
  public let refundedPrincipalBaseCents: Int64
  public let refundedBaseCents: Int64
  public let refundFxGainLossBaseCents: Int64
  public let reimbursementDeductionBaseCents: Int64
  public let netBaseCents: Int64
  public let allocationFrozen: Bool
  public let isEstimated: Bool
  public let reconcileStatus: QueryReconcileStatus
  public let note: String?
  public let order: LedgerOrderEmbeddedDTO
  public let payment: LedgerPaymentEmbeddedDTO
  public let refunds: [LedgerRefundDetailDTO]

  enum CodingKeys: String, CodingKey {
    case id
    case spaceID = "space_id"
    case orderID = "order_id"
    case paymentID = "payment_id"
    case settlementRole = "settlement_role"
    case detailStatus = "detail_status"
    case promoUnsplit = "promo_unsplit"
    case beneficiaryID = "beneficiary_id"
    case paymentLegs = "payment_legs"
    case title
    case merchantName = "merchant_name"
    case categoryID = "category_id"
    case categoryName = "category_name"
    case categoryLevel = "category_level"
    case parentCategoryID = "parent_category_id"
    case parentCategoryName = "parent_category_name"
    case accountingType = "accounting_type"
    case quantity
    case paidOn = "paid_on"
    case paidAt = "paid_at"
    case orderedOn = "ordered_on"
    case fundingAccountID = "funding_account_id"
    case fundingAccountName = "funding_account_name"
    case fundingSubtype = "funding_subtype"
    case channelAccountID = "channel_account_id"
    case channelAccountName = "channel_account_name"
    case payerUserID = "payer_user_id"
    case payerDisplayName = "payer_display_name"
    case orderCurrency = "order_currency"
    case paymentCurrency = "payment_currency"
    case baseCurrency = "base_currency"
    case grossOrderCents = "gross_order_cents"
    case allocatedDiscountCents = "allocated_discount_cents"
    case allocatedShippingCents = "allocated_shipping_cents"
    case allocatedOrderCents = "allocated_order_cents"
    case allocatedPaymentCents = "allocated_payment_cents"
    case allocatedBaseCents = "allocated_base_cents"
    case refundedOrderCents = "refunded_order_cents"
    case refundedPrincipalBaseCents = "refunded_principal_base_cents"
    case refundedBaseCents = "refunded_base_cents"
    case refundFxGainLossBaseCents = "refund_fx_gain_loss_base_cents"
    case reimbursementDeductionBaseCents = "reimbursement_deduction_base_cents"
    case netBaseCents = "net_base_cents"
    case allocationFrozen = "allocation_frozen"
    case isEstimated = "is_estimated"
    case reconcileStatus = "reconcile_status"
    case note
    case order
    case payment
    case refunds
  }

  public var categoryDisplayPath: String {
    if let parentCategoryName, !parentCategoryName.isEmpty {
      return "\(parentCategoryName) / \(categoryName)"
    }
    return categoryName
  }
}

public struct IncomeItemDTO: Codable, Equatable, Hashable, Identifiable, Sendable {
  public let id: String
  public let spaceID: String?
  public let incomeType: String
  public let categoryID: String
  public let categoryName: String
  public let parentCategoryID: String?
  public let parentCategoryName: String?
  public let channelAccountID: String?
  public let destinationAccountID: String?
  public let beneficiaryID: String?
  public let counterpartyName: String?
  public let title: String?
  public let currency: String?
  public let amountCents: Int64?
  public let baseAmountCents: Int64
  public let receivedOn: String?
  public let receivedAt: String?
  public let reconcileStatus: QueryReconcileStatus
  public let note: String?
  public let version: Int

  enum CodingKeys: String, CodingKey {
    case id
    case spaceID = "space_id"
    case incomeType = "income_type"
    case categoryID = "category_id"
    case categoryName = "category_name"
    case parentCategoryID = "parent_category_id"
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
    case receivedAt = "received_at"
    case reconcileStatus = "reconcile_status"
    case note
    case version
  }

  public var incomeTypeLabel: String {
    switch incomeType {
    case "real_income": return "经常性收入"
    case "investment_income": return "投资收益"
    case "shared_recovery": return "分摊收回"
    case "asset_sale_proceeds": return "资产变现"
    default: return incomeType
    }
  }
}

public struct OrphanRefundDTO: Codable, Equatable, Hashable, Identifiable, Sendable {
  public let id: String
  public let spaceID: String?
  public let matchStatus: String
  public let reconcileStatus: QueryReconcileStatus
  public let currency: String
  public let amountCents: Int64
  public let baseAmountCents: Int64
  public let refundedOn: String
  public let counterpartyName: String?
  public let candidateTitle: String?
  public let candidateMerchantName: String?
  public let note: String?

  enum CodingKeys: String, CodingKey {
    case id
    case spaceID = "space_id"
    case matchStatus = "match_status"
    case reconcileStatus = "reconcile_status"
    case currency
    case amountCents = "amount_cents"
    case baseAmountCents = "base_amount_cents"
    case refundedOn = "refunded_on"
    case counterpartyName = "counterparty_name"
    case candidateTitle = "candidate_title"
    case candidateMerchantName = "candidate_merchant_name"
    case note
  }
}

public struct QueryLedgerResponse: Codable, Equatable, Sendable {
  public let spaceID: String
  public let baseCurrency: String
  public let timezone: String
  public let totalCount: Int
  public let limit: Int
  public let offset: Int
  public let hasMore: Bool
  public let items: [LedgerItemDTO]
  public let incomes: [IncomeItemDTO]?
  public let orphanRefunds: [OrphanRefundDTO]?

  enum CodingKeys: String, CodingKey {
    case spaceID = "space_id"
    case baseCurrency = "base_currency"
    case timezone
    case totalCount = "total_count"
    case limit
    case offset
    case hasMore = "has_more"
    case items
    case incomes
    case orphanRefunds = "orphan_refunds"
  }
}

public struct CategoryChildSummaryDTO: Codable, Equatable, Hashable, Identifiable, Sendable {
  public var id: String { categoryID }
  public let categoryID: String
  public let categoryName: String
  public let itemCount: Int
  public let netBaseCents: Int64
  public let shareBps: Int

  enum CodingKeys: String, CodingKey {
    case categoryID = "category_id"
    case categoryName = "category_name"
    case itemCount = "item_count"
    case netBaseCents = "net_base_cents"
    case shareBps = "share_bps"
  }
}

public struct CategorySummaryDTO: Codable, Equatable, Hashable, Identifiable, Sendable {
  public var id: String { categoryID }
  public let categoryID: String
  public let categoryName: String
  public let itemCount: Int
  public let netBaseCents: Int64
  public let shareBps: Int
  public let children: [CategoryChildSummaryDTO]

  enum CodingKeys: String, CodingKey {
    case categoryID = "category_id"
    case categoryName = "category_name"
    case itemCount = "item_count"
    case netBaseCents = "net_base_cents"
    case shareBps = "share_bps"
    case children
  }
}

public struct CreditCardCycleSummaryDTO: Codable, Equatable, Hashable, Identifiable, Sendable {
  public var id: String { accountID }
  public let accountID: String
  public let accountName: String
  public let currency: String
  public let billingDay: Int
  public let dueDay: Int?
  public let cycleStartOn: String
  public let cycleEndOn: String
  public let dueOn: String?
  public let itemCount: Int
  public let grossBaseCents: Int64
  public let refundedPrincipalBaseCents: Int64
  public let netBaseCents: Int64
  public let dailyExpenseNetBaseCents: Int64
  public let assetPurchaseNetBaseCents: Int64
  public let needsReviewCount: Int

  enum CodingKeys: String, CodingKey {
    case accountID = "account_id"
    case accountName = "account_name"
    case currency
    case billingDay = "billing_day"
    case dueDay = "due_day"
    case cycleStartOn = "cycle_start_on"
    case cycleEndOn = "cycle_end_on"
    case dueOn = "due_on"
    case itemCount = "item_count"
    case grossBaseCents = "gross_base_cents"
    case refundedPrincipalBaseCents = "refunded_principal_base_cents"
    case netBaseCents = "net_base_cents"
    case dailyExpenseNetBaseCents = "daily_expense_net_base_cents"
    case assetPurchaseNetBaseCents = "asset_purchase_net_base_cents"
    case needsReviewCount = "needs_review_count"
  }
}

public struct SpendingSummaryDTO: Codable, Equatable, Sendable {
  public let spaceID: String
  public let baseCurrency: String
  public let timezone: String
  public let asOfOn: String
  public let reimbursementBasis: ReimbursementBasis
  public let reimbursementDeductionBaseCents: Int64
  public let dailyExpenseGrossBaseCents: Int64
  public let dailyExpenseRefundedPrincipalBaseCents: Int64
  public let dailyExpenseNetBaseCents: Int64
  public let dailyItemCount: Int
  public let assetPurchaseNetBaseCents: Int64
  public let assetPurchaseCount: Int
  public let totalAllItemsNetBaseCents: Int64
  public let itemCount: Int
  public let totalNetExpenseBaseCents: Int64
  public let unmatchedRefundsBaseCents: Int64
  public let totalIncomeBaseCents: Int64
  public let realIncomeBaseCents: Int64
  public let investmentIncomeBaseCents: Int64
  public let sharedRecoveryBaseCents: Int64
  public let assetSaleProceedsBaseCents: Int64
  public let operatingIncomeBaseCents: Int64
  public let netBalanceBaseCents: Int64
  public let needsReviewCount: Int
  public let needsReviewNetBaseCents: Int64
  public let needsReviewDailyNetBaseCents: Int64
  public let byCategory: [CategorySummaryDTO]
  public let creditCardCycles: [CreditCardCycleSummaryDTO]

  enum CodingKeys: String, CodingKey {
    case spaceID = "space_id"
    case baseCurrency = "base_currency"
    case timezone
    case asOfOn = "as_of_on"
    case reimbursementBasis = "reimbursement_basis"
    case reimbursementDeductionBaseCents = "reimbursement_deduction_base_cents"
    case dailyExpenseGrossBaseCents = "daily_expense_gross_base_cents"
    case dailyExpenseRefundedPrincipalBaseCents = "daily_expense_refunded_principal_base_cents"
    case dailyExpenseNetBaseCents = "daily_expense_net_base_cents"
    case dailyItemCount = "daily_item_count"
    case assetPurchaseNetBaseCents = "asset_purchase_net_base_cents"
    case assetPurchaseCount = "asset_purchase_count"
    case totalAllItemsNetBaseCents = "total_all_items_net_base_cents"
    case itemCount = "item_count"
    case totalNetExpenseBaseCents = "total_net_expense_base_cents"
    case unmatchedRefundsBaseCents = "unmatched_refunds_base_cents"
    case totalIncomeBaseCents = "total_income_base_cents"
    case realIncomeBaseCents = "real_income_base_cents"
    case investmentIncomeBaseCents = "investment_income_base_cents"
    case sharedRecoveryBaseCents = "shared_recovery_base_cents"
    case assetSaleProceedsBaseCents = "asset_sale_proceeds_base_cents"
    case operatingIncomeBaseCents = "operating_income_base_cents"
    case netBalanceBaseCents = "net_balance_base_cents"
    case needsReviewCount = "needs_review_count"
    case needsReviewNetBaseCents = "needs_review_net_base_cents"
    case needsReviewDailyNetBaseCents = "needs_review_daily_net_base_cents"
    case byCategory = "by_category"
    case creditCardCycles = "credit_card_cycles"
  }

  public init(
    spaceID: String,
    baseCurrency: String,
    timezone: String,
    asOfOn: String,
    reimbursementBasis: ReimbursementBasis = .submittedAndReimbursed,
    reimbursementDeductionBaseCents: Int64 = 0,
    dailyExpenseGrossBaseCents: Int64 = 0,
    dailyExpenseRefundedPrincipalBaseCents: Int64 = 0,
    dailyExpenseNetBaseCents: Int64,
    dailyItemCount: Int = 0,
    assetPurchaseNetBaseCents: Int64 = 0,
    assetPurchaseCount: Int = 0,
    totalAllItemsNetBaseCents: Int64 = 0,
    itemCount: Int = 0,
    totalNetExpenseBaseCents: Int64 = 0,
    unmatchedRefundsBaseCents: Int64 = 0,
    totalIncomeBaseCents: Int64 = 0,
    realIncomeBaseCents: Int64 = 0,
    investmentIncomeBaseCents: Int64 = 0,
    sharedRecoveryBaseCents: Int64 = 0,
    assetSaleProceedsBaseCents: Int64 = 0,
    operatingIncomeBaseCents: Int64 = 0,
    netBalanceBaseCents: Int64 = 0,
    needsReviewCount: Int = 0,
    needsReviewNetBaseCents: Int64 = 0,
    needsReviewDailyNetBaseCents: Int64 = 0,
    byCategory: [CategorySummaryDTO] = [],
    creditCardCycles: [CreditCardCycleSummaryDTO] = []
  ) {
    self.spaceID = spaceID
    self.baseCurrency = baseCurrency
    self.timezone = timezone
    self.asOfOn = asOfOn
    self.reimbursementBasis = reimbursementBasis
    self.reimbursementDeductionBaseCents = reimbursementDeductionBaseCents
    self.dailyExpenseGrossBaseCents = dailyExpenseGrossBaseCents
    self.dailyExpenseRefundedPrincipalBaseCents = dailyExpenseRefundedPrincipalBaseCents
    self.dailyExpenseNetBaseCents = dailyExpenseNetBaseCents
    self.dailyItemCount = dailyItemCount
    self.assetPurchaseNetBaseCents = assetPurchaseNetBaseCents
    self.assetPurchaseCount = assetPurchaseCount
    self.totalAllItemsNetBaseCents = totalAllItemsNetBaseCents
    self.itemCount = itemCount
    self.totalNetExpenseBaseCents = totalNetExpenseBaseCents
    self.unmatchedRefundsBaseCents = unmatchedRefundsBaseCents
    self.totalIncomeBaseCents = totalIncomeBaseCents
    self.realIncomeBaseCents = realIncomeBaseCents
    self.investmentIncomeBaseCents = investmentIncomeBaseCents
    self.sharedRecoveryBaseCents = sharedRecoveryBaseCents
    self.assetSaleProceedsBaseCents = assetSaleProceedsBaseCents
    self.operatingIncomeBaseCents = operatingIncomeBaseCents
    self.netBalanceBaseCents = netBalanceBaseCents
    self.needsReviewCount = needsReviewCount
    self.needsReviewNetBaseCents = needsReviewNetBaseCents
    self.needsReviewDailyNetBaseCents = needsReviewDailyNetBaseCents
    self.byCategory = byCategory
    self.creditCardCycles = creditCardCycles
  }
}
