import Foundation

public enum ConsumableStatusFilter: String, CaseIterable, Identifiable, Sendable {
  case active
  case low
  case archived
  case all

  public var id: String { rawValue }

  public var label: String {
    switch self {
    case .active: return "活跃"
    case .low: return "低库存"
    case .archived: return "已归档"
    case .all: return "全部"
    }
  }
}

public enum ConsumableLifecycleUrgency: Equatable, Sendable {
  case normal
  case dueSoon
  case overdue
  case notInUse
}

public struct ConsumableDTO: Codable, Equatable, Hashable, Identifiable, Sendable {
  public let id: String
  public let spaceID: String
  public let name: String
  public let category: String?
  public let unitLabel: String?
  public let notes: String?
  public let unopenedStock: Int
  public let lowStockThreshold: Int
  public let status: String
  public let openedOn: String?
  public let lastFinishedOn: String?
  public let averageDays: Double?
  public let needsCalibration: Bool
  public let lowStock: Bool
  public let expectedFinishOn: String?
  public let remainingDays: Double?

  enum CodingKeys: String, CodingKey {
    case id, name, category, notes, status
    case spaceID = "space_id"
    case unitLabel = "unit_label"
    case unopenedStock = "unopened_stock"
    case lowStockThreshold = "low_stock_threshold"
    case openedOn = "opened_on"
    case lastFinishedOn = "last_finished_on"
    case averageDays = "average_days"
    case needsCalibration = "needs_calibration"
    case lowStock = "low_stock"
    case expectedFinishOn = "expected_finish_on"
    case remainingDays = "remaining_days"
  }

  public init(
    id: String,
    spaceID: String,
    name: String,
    category: String? = nil,
    unitLabel: String? = nil,
    notes: String? = nil,
    unopenedStock: Int = 0,
    lowStockThreshold: Int = 1,
    status: String = "active",
    openedOn: String? = nil,
    lastFinishedOn: String? = nil,
    averageDays: Double? = nil,
    needsCalibration: Bool = false,
    lowStock: Bool = false,
    expectedFinishOn: String? = nil,
    remainingDays: Double? = nil
  ) {
    self.id = id
    self.spaceID = spaceID
    self.name = name
    self.category = category
    self.unitLabel = unitLabel
    self.notes = notes
    self.unopenedStock = unopenedStock
    self.lowStockThreshold = lowStockThreshold
    self.status = status
    self.openedOn = openedOn
    self.lastFinishedOn = lastFinishedOn
    self.averageDays = averageDays
    self.needsCalibration = needsCalibration
    self.lowStock = lowStock
    self.expectedFinishOn = expectedFinishOn
    self.remainingDays = remainingDays
  }

  public var isActive: Bool { status == "active" }
  public var isInUse: Bool { openedOn != nil }
  public var averageDaysInt: Int? { averageDays.map { max(1, Int($0.rounded())) } }
  public var remainingDaysInt: Int? { remainingDays.map { Int($0.rounded()) } }

  public var urgency: ConsumableLifecycleUrgency {
    guard isInUse else { return .notInUse }
    guard let rem = remainingDaysInt else { return .normal }
    if rem < 0 { return .overdue }
    if rem <= 7 { return .dueSoon }
    return .normal
  }

  /// Fraction in `0...1` representing elapsed cycle progress for progress bar UI.
  public var cycleProgressFraction: Double? {
    guard isInUse, let avg = averageDaysInt, avg > 0, let rem = remainingDaysInt else {
      return nil
    }
    let elapsed = avg - rem
    return min(1.0, max(0.0, Double(elapsed) / Double(avg)))
  }
}

public struct UnclaimedConsumablePurchaseDTO: Codable, Equatable, Hashable, Identifiable, Sendable {
  public var id: String { orderItemID }
  public let orderItemID: String
  public let title: String
  public let quantity: Int
  public let paidOn: String
  public let merchantName: String

  enum CodingKeys: String, CodingKey {
    case orderItemID = "order_item_id"
    case title, quantity
    case paidOn = "paid_on"
    case merchantName = "merchant_name"
  }
}

public struct ConsumableSummaryDTO: Codable, Equatable, Sendable {
  public let inUse: Int
  public let dueSoon: Int
  public let lowStock: Int
  public let unclaimed: Int

  enum CodingKeys: String, CodingKey {
    case inUse = "in_use"
    case dueSoon = "due_soon"
    case lowStock = "low_stock"
    case unclaimed
  }

  public init(inUse: Int = 0, dueSoon: Int = 0, lowStock: Int = 0, unclaimed: Int = 0) {
    self.inUse = inUse
    self.dueSoon = dueSoon
    self.lowStock = lowStock
    self.unclaimed = unclaimed
  }
}

public struct ConsumablesFullListResponse: Codable, Equatable, Sendable {
  public let today: String
  public let spaceID: String
  public let consumables: [ConsumableDTO]
  public let unclaimed: [UnclaimedConsumablePurchaseDTO]
  public let summary: ConsumableSummaryDTO

  enum CodingKeys: String, CodingKey {
    case today
    case spaceID = "space_id"
    case consumables, unclaimed, summary
  }

  public init(
    today: String,
    spaceID: String,
    consumables: [ConsumableDTO],
    unclaimed: [UnclaimedConsumablePurchaseDTO] = [],
    summary: ConsumableSummaryDTO = .init()
  ) {
    self.today = today
    self.spaceID = spaceID
    self.consumables = consumables
    self.unclaimed = unclaimed
    self.summary = summary
  }
}

public struct ConsumableLogDTO: Codable, Equatable, Hashable, Identifiable, Sendable {
  public let id: Int
  public let event: String
  public let occurredOn: String
  public let stockDelta: Int
  public let orderItemID: String?
  public let openedOn: String?

  enum CodingKeys: String, CodingKey {
    case id, event
    case occurredOn = "occurred_on"
    case stockDelta = "stock_delta"
    case orderItemID = "order_item_id"
    case openedOn = "opened_on"
  }

  public var eventLabel: String {
    switch event {
    case "purchase": return "采购入库"
    case "return": return "退货扣减"
    case "shortfall": return "退货库存不足"
    case "open": return "开封使用"
    case "finish": return "已用完"
    case "restock": return "手动补货"
    case "archive": return "停用归档"
    case "restore": return "恢复启用"
    case "calibrate": return "库存校准"
    default: return event
    }
  }
}

public struct ConsumableDetailResponse: Codable, Equatable, Sendable {
  public let consumable: ConsumableDTO
  public let logs: [ConsumableLogDTO]
}

public struct ConsumableCommandResponse: Codable, Equatable, Sendable {
  public let consumableID: String
  public let unopenedStock: Int
  public let status: String
  public let openedOn: String?
  public let idempotentReplay: Bool?

  enum CodingKeys: String, CodingKey {
    case consumableID = "consumable_id"
    case unopenedStock = "unopened_stock"
    case status
    case openedOn = "opened_on"
    case idempotentReplay = "idempotent_replay"
  }
}

// MARK: - Strict Server Write Payloads (`src/ledger/consumables.ts`)

public struct CreateConsumableRequest: Encodable, Sendable {
  public let action = "create"
  public let idempotencyKey: String
  public let name: String
  public let unitLabel: String?
  public let category: String?
  public let notes: String?
  public let lowStockThreshold: Int
  public let unopenedStock: Int

  enum CodingKeys: String, CodingKey {
    case action, name, category, notes
    case idempotencyKey = "idempotency_key"
    case unitLabel = "unit_label"
    case lowStockThreshold = "low_stock_threshold"
    case unopenedStock = "unopened_stock"
  }

  public init(
    idempotencyKey: String,
    name: String,
    unitLabel: String? = nil,
    category: String? = nil,
    notes: String? = nil,
    lowStockThreshold: Int = 1,
    unopenedStock: Int = 0
  ) {
    self.idempotencyKey = idempotencyKey
    self.name = name
    self.unitLabel = unitLabel
    self.category = category
    self.notes = notes
    self.lowStockThreshold = lowStockThreshold
    self.unopenedStock = unopenedStock
  }
}

public struct ClaimConsumableRequest: Encodable, Sendable {
  public let action = "claim"
  public let idempotencyKey: String
  public let orderItemIDs: [String]
  public let consumableID: String?
  public let newConsumableName: String?

  enum CodingKeys: String, CodingKey {
    case action
    case idempotencyKey = "idempotency_key"
    case orderItemIDs = "order_item_ids"
    case consumableID = "consumable_id"
    case newConsumableName = "new_consumable_name"
  }

  public init(
    idempotencyKey: String,
    orderItemIDs: [String],
    consumableID: String? = nil,
    newConsumableName: String? = nil
  ) {
    self.idempotencyKey = idempotencyKey
    self.orderItemIDs = orderItemIDs
    self.consumableID = consumableID
    self.newConsumableName = newConsumableName
  }
}

public struct RestockConsumableRequest: Encodable, Sendable {
  public let action = "restock"
  public let idempotencyKey: String
  public let consumableID: String
  public let quantity: Int

  enum CodingKeys: String, CodingKey {
    case action, quantity
    case idempotencyKey = "idempotency_key"
    case consumableID = "consumable_id"
  }

  public init(idempotencyKey: String, consumableID: String, quantity: Int) {
    self.idempotencyKey = idempotencyKey
    self.consumableID = consumableID
    self.quantity = quantity
  }
}

public struct LifecycleConsumableRequest: Encodable, Sendable {
  public let action: String
  public let idempotencyKey: String
  public let consumableID: String
  public let occurredOn: String?

  enum CodingKeys: String, CodingKey {
    case action
    case idempotencyKey = "idempotency_key"
    case consumableID = "consumable_id"
    case occurredOn = "occurred_on"
  }

  public init(action: String, idempotencyKey: String, consumableID: String, occurredOn: String? = nil) {
    self.action = action
    self.idempotencyKey = idempotencyKey
    self.consumableID = consumableID
    self.occurredOn = occurredOn
  }
}

public struct CalibrateConsumableRequest: Encodable, Sendable {
  public let action = "calibrate"
  public let idempotencyKey: String
  public let consumableID: String
  public let unopenedStock: Int

  enum CodingKeys: String, CodingKey {
    case action
    case idempotencyKey = "idempotency_key"
    case consumableID = "consumable_id"
    case unopenedStock = "unopened_stock"
  }

  public init(idempotencyKey: String, consumableID: String, unopenedStock: Int) {
    self.idempotencyKey = idempotencyKey
    self.consumableID = consumableID
    self.unopenedStock = unopenedStock
  }
}
