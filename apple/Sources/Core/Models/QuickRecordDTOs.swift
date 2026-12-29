import Foundation

public enum QuickRecordKind: String, Codable, CaseIterable, Identifiable, Sendable {
  case expense
  case income
  case transfer
  case refund

  public var id: String { rawValue }

  public var label: String {
    switch self {
    case .expense: return "消费"
    case .income: return "收入"
    case .transfer: return "转账"
    case .refund: return "退款"
    }
  }
}

public enum IncomeType: String, Codable, CaseIterable, Identifiable, Sendable {
  case realIncome = "real_income"
  case investmentIncome = "investment_income"
  case sharedRecovery = "shared_recovery"
  case assetSaleProceeds = "asset_sale_proceeds"

  public var id: String { rawValue }

  public var label: String {
    switch self {
    case .realIncome: return "经常性收入"
    case .investmentIncome: return "投资收益"
    case .sharedRecovery: return "分摊收回"
    case .assetSaleProceeds: return "闲置变现"
    }
  }
}

public enum TransferType: String, Codable, CaseIterable, Identifiable, Sendable {
  case creditRepayment = "credit_repayment"
  case bankTransfer = "bank_transfer"
  case topUp = "top_up"
  case withdrawal = "withdrawal"
  case investmentPurchase = "investment_purchase"
  case investmentRedeem = "investment_redeem"
  case other = "other"

  public var id: String { rawValue }

  public var label: String {
    switch self {
    case .creditRepayment: return "信用卡还款"
    case .bankTransfer: return "银行转账"
    case .topUp: return "账户充值"
    case .withdrawal: return "账户提现"
    case .investmentPurchase: return "理财申购"
    case .investmentRedeem: return "理财赎回"
    case .other: return "其他流转"
    }
  }
}

public struct PurchaseRecordRequest: Codable, Equatable, Sendable {
  public let idempotencyKey: String
  public let merchantName: String
  public let title: String
  public let categoryID: String
  public let accountingType: AccountingType
  public let amountCents: Int64
  public let paymentCurrency: String
  public let orderCurrency: String
  public let fundingAccountID: String?
  public let channelAccountID: String?
  public let beneficiaryID: String?
  public let baseAmountCents: Int64?
  public let paidOn: String?
  public let createFixedAsset: Bool?
  public let consumableID: String?
  public let newConsumableName: String?
  public let quantity: Int?
  public let note: String?

  enum CodingKeys: String, CodingKey {
    case idempotencyKey = "idempotency_key"
    case merchantName = "merchant_name"
    case title
    case categoryID = "category_id"
    case accountingType = "accounting_type"
    case amountCents = "amount_cents"
    case paymentCurrency = "payment_currency"
    case orderCurrency = "order_currency"
    case fundingAccountID = "funding_account_id"
    case channelAccountID = "channel_account_id"
    case beneficiaryID = "beneficiary_id"
    case baseAmountCents = "base_amount_cents"
    case paidOn = "paid_on"
    case createFixedAsset = "create_fixed_asset"
    case consumableID = "consumable_id"
    case newConsumableName = "new_consumable_name"
    case quantity
    case note
  }

  public init(
    idempotencyKey: String,
    merchantName: String,
    title: String,
    categoryID: String,
    accountingType: AccountingType = .dailyExpense,
    amountCents: Int64,
    paymentCurrency: String,
    orderCurrency: String? = nil,
    fundingAccountID: String? = nil,
    channelAccountID: String? = nil,
    beneficiaryID: String? = nil,
    baseAmountCents: Int64? = nil,
    paidOn: String? = nil,
    createFixedAsset: Bool? = nil,
    consumableID: String? = nil,
    newConsumableName: String? = nil,
    quantity: Int? = nil,
    note: String? = nil
  ) {
    self.idempotencyKey = idempotencyKey
    self.merchantName = merchantName
    self.title = title
    self.categoryID = categoryID
    self.accountingType = accountingType
    self.amountCents = amountCents
    self.paymentCurrency = paymentCurrency
    self.orderCurrency = orderCurrency ?? paymentCurrency
    self.fundingAccountID = fundingAccountID
    self.channelAccountID = channelAccountID
    self.beneficiaryID = beneficiaryID
    self.baseAmountCents = baseAmountCents
    self.paidOn = paidOn
    self.createFixedAsset = createFixedAsset
    self.consumableID = consumableID
    self.newConsumableName = newConsumableName
    self.quantity = quantity
    self.note = note
  }
}

public struct PurchaseRecordResponse: Codable, Equatable, Sendable {
  public struct PaymentSummary: Codable, Equatable, Sendable {
    public let id: String
    public let amountCents: Int64
    public let baseAmountCents: Int64
    public let currency: String
    public let paidOn: String

    enum CodingKeys: String, CodingKey {
      case id, currency
      case amountCents = "amount_cents"
      case baseAmountCents = "base_amount_cents"
      case paidOn = "paid_on"
    }
  }

  public struct OrderSummary: Codable, Equatable, Sendable {
    public let id: String
  }

  public struct ItemSummary: Codable, Equatable, Sendable {
    public let id: String
  }

  public let spaceID: String
  public let payment: PaymentSummary
  public let order: OrderSummary
  public let items: [ItemSummary]
  public let idempotentReplay: Bool?

  enum CodingKeys: String, CodingKey {
    case spaceID = "space_id"
    case payment, order, items
    case idempotentReplay = "idempotent_replay"
  }
}

public struct IncomeRecordRequest: Codable, Equatable, Sendable {
  public let idempotencyKey: String
  public let title: String
  public let counterpartyName: String
  public let incomeType: IncomeType
  public let categoryID: String
  public let destinationAccountID: String?
  public let channelAccountID: String?
  public let beneficiaryID: String?
  public let currency: String
  public let amountCents: Int64
  public let baseAmountCents: Int64?
  public let receivedOn: String?
  public let note: String?

  enum CodingKeys: String, CodingKey {
    case idempotencyKey = "idempotency_key"
    case title
    case counterpartyName = "counterparty_name"
    case incomeType = "income_type"
    case categoryID = "category_id"
    case destinationAccountID = "destination_account_id"
    case channelAccountID = "channel_account_id"
    case beneficiaryID = "beneficiary_id"
    case currency
    case amountCents = "amount_cents"
    case baseAmountCents = "base_amount_cents"
    case receivedOn = "received_on"
    case note
  }

  public init(
    idempotencyKey: String,
    title: String,
    counterpartyName: String,
    incomeType: IncomeType = .realIncome,
    categoryID: String,
    destinationAccountID: String? = nil,
    channelAccountID: String? = nil,
    beneficiaryID: String? = nil,
    currency: String,
    amountCents: Int64,
    baseAmountCents: Int64? = nil,
    receivedOn: String? = nil,
    note: String? = nil
  ) {
    self.idempotencyKey = idempotencyKey
    self.title = title
    self.counterpartyName = counterpartyName
    self.incomeType = incomeType
    self.categoryID = categoryID
    self.destinationAccountID = destinationAccountID
    self.channelAccountID = channelAccountID
    self.beneficiaryID = beneficiaryID
    self.currency = currency
    self.amountCents = amountCents
    self.baseAmountCents = baseAmountCents
    self.receivedOn = receivedOn
    self.note = note
  }
}

public struct IncomeRecordResponse: Codable, Equatable, Sendable {
  public struct RecordedIncome: Codable, Equatable, Sendable {
    public let id: String
    public let amountCents: Int64
    public let baseAmountCents: Int64

    enum CodingKeys: String, CodingKey {
      case id
      case amountCents = "amount_cents"
      case baseAmountCents = "base_amount_cents"
    }
  }

  public let spaceID: String
  public let income: RecordedIncome
  public let idempotentReplay: Bool?

  enum CodingKeys: String, CodingKey {
    case spaceID = "space_id"
    case income
    case idempotentReplay = "idempotent_replay"
  }
}

public struct TransferRecordRequest: Codable, Equatable, Sendable {
  public let idempotencyKey: String
  public let fromAccountID: String
  public let toAccountID: String
  public let transferType: TransferType
  public let currency: String
  public let amountCents: Int64
  public let baseAmountCents: Int64?
  public let transferredOn: String?
  public let note: String?

  enum CodingKeys: String, CodingKey {
    case idempotencyKey = "idempotency_key"
    case fromAccountID = "from_account_id"
    case toAccountID = "to_account_id"
    case transferType = "transfer_type"
    case currency
    case amountCents = "amount_cents"
    case baseAmountCents = "base_amount_cents"
    case transferredOn = "transferred_on"
    case note
  }

  public init(
    idempotencyKey: String,
    fromAccountID: String,
    toAccountID: String,
    transferType: TransferType,
    currency: String,
    amountCents: Int64,
    baseAmountCents: Int64? = nil,
    transferredOn: String? = nil,
    note: String? = nil
  ) {
    self.idempotencyKey = idempotencyKey
    self.fromAccountID = fromAccountID
    self.toAccountID = toAccountID
    self.transferType = transferType
    self.currency = currency
    self.amountCents = amountCents
    self.baseAmountCents = baseAmountCents
    self.transferredOn = transferredOn
    self.note = note
  }
}

public struct TransferRecordResponse: Codable, Equatable, Sendable {
  public struct RecordedTransfer: Codable, Equatable, Sendable {
    public let id: String
    public let amountCents: Int64
    public let baseAmountCents: Int64

    enum CodingKeys: String, CodingKey {
      case id
      case amountCents = "amount_cents"
      case baseAmountCents = "base_amount_cents"
    }
  }

  public let transfer: RecordedTransfer
  public let idempotentReplay: Bool?

  enum CodingKeys: String, CodingKey {
    case transfer
    case idempotentReplay = "idempotent_replay"
  }
}

public struct RefundRecordRequest: Codable, Equatable, Sendable {
  public let idempotencyKey: String
  public let amountCents: Int64
  public let currency: String
  public let orderItemID: String?
  public let counterpartyName: String?
  public let destinationAccountID: String?
  public let channelAccountID: String?
  public let baseAmountCents: Int64?
  public let refundedOn: String?
  public let note: String?

  enum CodingKeys: String, CodingKey {
    case idempotencyKey = "idempotency_key"
    case amountCents = "amount_cents"
    case currency
    case orderItemID = "order_item_id"
    case counterpartyName = "counterparty_name"
    case destinationAccountID = "destination_account_id"
    case channelAccountID = "channel_account_id"
    case baseAmountCents = "base_amount_cents"
    case refundedOn = "refunded_on"
    case note
  }

  public init(
    idempotencyKey: String,
    amountCents: Int64,
    currency: String,
    orderItemID: String? = nil,
    counterpartyName: String? = nil,
    destinationAccountID: String? = nil,
    channelAccountID: String? = nil,
    baseAmountCents: Int64? = nil,
    refundedOn: String? = nil,
    note: String? = nil
  ) {
    self.idempotencyKey = idempotencyKey
    self.amountCents = amountCents
    self.currency = currency
    self.orderItemID = orderItemID
    self.counterpartyName = counterpartyName
    self.destinationAccountID = destinationAccountID
    self.channelAccountID = channelAccountID
    self.baseAmountCents = baseAmountCents
    self.refundedOn = refundedOn
    self.note = note
  }
}

public struct RefundRecordResponse: Codable, Equatable, Sendable {
  public struct RecordedRefund: Codable, Equatable, Sendable {
    public let id: String
    public let amountCents: Int64
    public let baseAmountCents: Int64

    enum CodingKeys: String, CodingKey {
      case id
      case amountCents = "amount_cents"
      case baseAmountCents = "base_amount_cents"
    }
  }

  public let spaceID: String?
  public let refund: RecordedRefund
  public let idempotentReplay: Bool?

  enum CodingKeys: String, CodingKey {
    case spaceID = "space_id"
    case refund
    case idempotentReplay = "idempotent_replay"
  }
}
