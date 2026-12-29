import Foundation

public enum FixedAssetStatus: String, Codable, CaseIterable, Identifiable, Sendable {
  case active
  case idle
  case sold
  case scrapped
  case returned

  public var id: String { rawValue }

  public var label: String {
    switch self {
    case .active: return "在用"
    case .idle: return "闲置"
    case .sold: return "已售出"
    case .scrapped: return "已报废"
    case .returned: return "已退货"
    }
  }

  public var isDisposed: Bool {
    switch self {
    case .active, .idle: return false
    case .sold, .scrapped, .returned: return true
    }
  }
}

public enum FixedAssetDisposalStatus: String, Codable, CaseIterable, Identifiable, Sendable {
  case sold
  case scrapped
  case returned

  public var id: String { rawValue }

  public var label: String {
    switch self {
    case .sold: return "已售出"
    case .scrapped: return "已报废"
    case .returned: return "已退货"
    }
  }
}

public enum FixedAssetWarrantyStatus: String, Codable, Equatable, Sendable {
  case unknown
  case covered
  case expiring
  case expired

  public var label: String {
    switch self {
    case .unknown: return "无保修信息"
    case .covered: return "在保"
    case .expiring: return "30 天内到期"
    case .expired: return "已过保"
    }
  }
}

public enum FixedAssetSortOption: String, CaseIterable, Identifiable, Sendable {
  case dailyCostDesc
  case purchasedDesc
  case warrantySoon

  public var id: String { rawValue }

  public var label: String {
    switch self {
    case .dailyCostDesc: return "日均成本高→低"
    case .purchasedDesc: return "购入日期新→旧"
    case .warrantySoon: return "保修到期临近"
    }
  }
}

public struct FixedAssetDTO: Codable, Equatable, Hashable, Identifiable, Sendable {
  public let id: String
  public let spaceID: String
  public let name: String
  public let status: FixedAssetStatus
  public let category: String?
  public let notes: String?
  public let orderItemID: String?
  public let orderID: String?
  public let merchantName: String?
  public let originalCostCents: Int64?
  public let refundedCents: Int64
  public let purchasedOn: String
  public let warrantyUntil: String?
  public let disposedOn: String?
  public let disposalProceedsCents: Int64
  public let disposalIncomeID: String?
  public let holdingDays: Int
  public let netCostCents: Int64?
  public let dailyCostCents: Int64?
  public let warrantyDaysRemaining: Double?
  public let warrantyStatus: FixedAssetWarrantyStatus

  enum CodingKeys: String, CodingKey {
    case id, name, status, category, notes
    case spaceID = "space_id"
    case orderItemID = "order_item_id"
    case orderID = "order_id"
    case merchantName = "merchant_name"
    case originalCostCents = "original_cost_cents"
    case refundedCents = "refunded_cents"
    case purchasedOn = "purchased_on"
    case warrantyUntil = "warranty_until"
    case disposedOn = "disposed_on"
    case disposalProceedsCents = "disposal_proceeds_cents"
    case disposalIncomeID = "disposal_income_id"
    case holdingDays = "holding_days"
    case netCostCents = "net_cost_cents"
    case dailyCostCents = "daily_cost_cents"
    case warrantyDaysRemaining = "warranty_days_remaining"
    case warrantyStatus = "warranty_status"
  }

  public init(
    id: String,
    spaceID: String,
    name: String,
    status: FixedAssetStatus,
    category: String? = nil,
    notes: String? = nil,
    orderItemID: String? = nil,
    orderID: String? = nil,
    merchantName: String? = nil,
    originalCostCents: Int64? = nil,
    refundedCents: Int64 = 0,
    purchasedOn: String,
    warrantyUntil: String? = nil,
    disposedOn: String? = nil,
    disposalProceedsCents: Int64 = 0,
    disposalIncomeID: String? = nil,
    holdingDays: Int = 1,
    netCostCents: Int64? = nil,
    dailyCostCents: Int64? = nil,
    warrantyDaysRemaining: Double? = nil,
    warrantyStatus: FixedAssetWarrantyStatus = .unknown
  ) {
    self.id = id
    self.spaceID = spaceID
    self.name = name
    self.status = status
    self.category = category
    self.notes = notes
    self.orderItemID = orderItemID
    self.orderID = orderID
    self.merchantName = merchantName
    self.originalCostCents = originalCostCents
    self.refundedCents = refundedCents
    self.purchasedOn = purchasedOn
    self.warrantyUntil = warrantyUntil
    self.disposedOn = disposedOn
    self.disposalProceedsCents = disposalProceedsCents
    self.disposalIncomeID = disposalIncomeID
    self.holdingDays = holdingDays
    self.netCostCents = netCostCents
    self.dailyCostCents = dailyCostCents
    self.warrantyDaysRemaining = warrantyDaysRemaining
    self.warrantyStatus = warrantyStatus
  }

  public var warrantyDaysRemainingInt: Int? {
    warrantyDaysRemaining.map { Int($0.rounded()) }
  }

  /// Pure `Int64` net disposal gain/loss (`proceeds - netCost`). Negative means net holding cost / loss.
  public func projectedNetGainLossCents(proceedsCents: Int64) -> Int64? {
    guard let netCostCents else { return nil }
    return proceedsCents - netCostCents
  }
}

public struct FixedAssetSummaryDTO: Codable, Equatable, Sendable {
  public let activeCount: Int
  public let netCostCents: Int64?
  public let dailyCostCents: Int64?
  public let unknownCount: Int
  public let expiringCount: Int

  enum CodingKeys: String, CodingKey {
    case activeCount = "active_count"
    case netCostCents = "net_cost_cents"
    case dailyCostCents = "daily_cost_cents"
    case unknownCount = "unknown_count"
    case expiringCount = "expiring_count"
  }

  public init(
    activeCount: Int = 0,
    netCostCents: Int64? = nil,
    dailyCostCents: Int64? = nil,
    unknownCount: Int = 0,
    expiringCount: Int = 0
  ) {
    self.activeCount = activeCount
    self.netCostCents = netCostCents
    self.dailyCostCents = dailyCostCents
    self.unknownCount = unknownCount
    self.expiringCount = expiringCount
  }
}

public struct FixedAssetListResponse: Codable, Equatable, Sendable {
  public let spaceID: String
  public let today: String
  public let assets: [FixedAssetDTO]
  public let summary: FixedAssetSummaryDTO

  enum CodingKeys: String, CodingKey {
    case spaceID = "space_id"
    case today, assets, summary
  }

  public init(spaceID: String, today: String, assets: [FixedAssetDTO], summary: FixedAssetSummaryDTO) {
    self.spaceID = spaceID
    self.today = today
    self.assets = assets
    self.summary = summary
  }
}

public struct FixedAssetDetailResponse: Codable, Equatable, Sendable {
  public let asset: FixedAssetDTO
}

// MARK: - Strict Server Write Payloads (`src/ledger/fixed-assets.ts`)

public struct CreateFixedAssetRequest: Encodable, Sendable {
  public let name: String
  public let category: String?
  public let notes: String?
  public let warrantyUntil: String?
  public let status: FixedAssetStatus
  /// Explicitly serialized as JSON `null` when unknown (server checks `input.original_cost_cents === null`).
  public let originalCostCents: Int64?
  public let purchasedOn: String

  enum CodingKeys: String, CodingKey {
    case action, name, category, notes, status
    case warrantyUntil = "warranty_until"
    case originalCostCents = "original_cost_cents"
    case purchasedOn = "purchased_on"
  }

  public init(
    name: String,
    category: String? = nil,
    notes: String? = nil,
    warrantyUntil: String? = nil,
    status: FixedAssetStatus = .active,
    originalCostCents: Int64?,
    purchasedOn: String
  ) {
    self.name = name
    self.category = category
    self.notes = notes
    self.warrantyUntil = warrantyUntil
    self.status = status
    self.originalCostCents = originalCostCents
    self.purchasedOn = purchasedOn
  }

  public func encode(to encoder: Encoder) throws {
    var container = encoder.container(keyedBy: CodingKeys.self)
    try container.encode("create", forKey: .action)
    try container.encode(name, forKey: .name)
    try container.encode(category, forKey: .category)
    try container.encode(notes, forKey: .notes)
    try container.encode(warrantyUntil, forKey: .warrantyUntil)
    try container.encode(status == .idle ? "idle" : "active", forKey: .status)
    if let originalCostCents {
      try container.encode(originalCostCents, forKey: .originalCostCents)
    } else {
      try container.encodeNil(forKey: .originalCostCents)
    }
    try container.encode(purchasedOn, forKey: .purchasedOn)
  }
}

public struct UpdateFixedAssetRequest: Encodable, Sendable {
  public let fixedAssetID: String
  public let name: String
  public let category: String?
  public let notes: String?
  public let warrantyUntil: String?
  /// Must be `nil` (omitted) for already-disposed assets so server does not return `409 asset_already_disposed`.
  public let status: FixedAssetStatus?

  enum CodingKeys: String, CodingKey {
    case action, name, category, notes, status
    case fixedAssetID = "fixed_asset_id"
    case warrantyUntil = "warranty_until"
  }

  public init(
    fixedAssetID: String,
    name: String,
    category: String? = nil,
    notes: String? = nil,
    warrantyUntil: String? = nil,
    status: FixedAssetStatus? = nil
  ) {
    self.fixedAssetID = fixedAssetID
    self.name = name
    self.category = category
    self.notes = notes
    self.warrantyUntil = warrantyUntil
    self.status = status
  }

  public func encode(to encoder: Encoder) throws {
    var container = encoder.container(keyedBy: CodingKeys.self)
    try container.encode("update", forKey: .action)
    try container.encode(fixedAssetID, forKey: .fixedAssetID)
    try container.encode(name, forKey: .name)
    if let category {
      try container.encode(category, forKey: .category)
    } else {
      try container.encodeNil(forKey: .category)
    }
    if let notes {
      try container.encode(notes, forKey: .notes)
    } else {
      try container.encodeNil(forKey: .notes)
    }
    if let warrantyUntil {
      try container.encode(warrantyUntil, forKey: .warrantyUntil)
    } else {
      try container.encodeNil(forKey: .warrantyUntil)
    }
    if let status, !status.isDisposed {
      try container.encode(status.rawValue, forKey: .status)
    }
  }
}

public struct DisposeFixedAssetRequest: Encodable, Sendable {
  public let fixedAssetID: String
  public let status: FixedAssetDisposalStatus
  public let disposedOn: String
  public let disposalProceedsCents: Int64?
  public let recordIncome: Bool
  public let destinationAccountID: String?
  public let categoryID: String?

  enum CodingKeys: String, CodingKey {
    case action, status
    case fixedAssetID = "fixed_asset_id"
    case disposedOn = "disposed_on"
    case disposalProceedsCents = "disposal_proceeds_cents"
    case recordIncome = "record_income"
    case destinationAccountID = "destination_account_id"
    case categoryID = "category_id"
  }

  public init(
    fixedAssetID: String,
    status: FixedAssetDisposalStatus,
    disposedOn: String,
    disposalProceedsCents: Int64? = nil,
    recordIncome: Bool = false,
    destinationAccountID: String? = nil,
    categoryID: String? = nil
  ) {
    self.fixedAssetID = fixedAssetID
    self.status = status
    self.disposedOn = disposedOn
    self.disposalProceedsCents = disposalProceedsCents
    self.recordIncome = recordIncome
    self.destinationAccountID = destinationAccountID
    self.categoryID = categoryID
  }

  public func encode(to encoder: Encoder) throws {
    var container = encoder.container(keyedBy: CodingKeys.self)
    try container.encode("dispose", forKey: .action)
    try container.encode(fixedAssetID, forKey: .fixedAssetID)
    try container.encode(status.rawValue, forKey: .status)
    try container.encode(disposedOn, forKey: .disposedOn)
    if status == .sold {
      if let disposalProceedsCents {
        try container.encode(disposalProceedsCents, forKey: .disposalProceedsCents)
      }
      if recordIncome {
        try container.encode(true, forKey: .recordIncome)
        if let destinationAccountID, !destinationAccountID.isEmpty {
          try container.encode(destinationAccountID, forKey: .destinationAccountID)
        }
        if let categoryID, !categoryID.isEmpty {
          try container.encode(categoryID, forKey: .categoryID)
        }
      }
    }
  }
}
