import Foundation

public enum AccountKind: String, Codable, Equatable, Sendable {
  case paymentChannel = "payment_channel"
  case fundingAccount = "funding_account"
}

public struct AccountDTO: Codable, Equatable, Hashable, Identifiable, Sendable {
  public let id: String
  public let spaceID: String
  public let name: String
  public let accountKind: AccountKind
  public let fundingSubtype: String?
  public let currency: String
  public let billingDay: Int?
  public let dueDay: Int?
  public let balanceSnapshotCents: Int64?
  public let isArchived: Bool

  enum CodingKeys: String, CodingKey {
    case id
    case spaceID = "space_id"
    case name
    case accountKind = "account_kind"
    case fundingSubtype = "funding_subtype"
    case currency
    case billingDay = "billing_day"
    case dueDay = "due_day"
    case balanceSnapshotCents = "balance_snapshot_cents"
    case isArchived = "is_archived"
  }

  public init(
    id: String,
    spaceID: String,
    name: String,
    accountKind: AccountKind,
    fundingSubtype: String? = nil,
    currency: String = "CNY",
    billingDay: Int? = nil,
    dueDay: Int? = nil,
    balanceSnapshotCents: Int64? = nil,
    isArchived: Bool = false
  ) {
    self.id = id
    self.spaceID = spaceID
    self.name = name
    self.accountKind = accountKind
    self.fundingSubtype = fundingSubtype
    self.currency = currency
    self.billingDay = billingDay
    self.dueDay = dueDay
    self.balanceSnapshotCents = balanceSnapshotCents
    self.isArchived = isArchived
  }
}

public struct AccountsResponse: Codable, Equatable, Sendable {
  public let accounts: [AccountDTO]
}

public struct CategoryDTO: Codable, Equatable, Hashable, Identifiable, Sendable {
  public let id: String
  public let spaceID: String
  public let direction: String
  public let level: Int
  public let parentID: String?
  public let name: String
  public let sortOrder: Int
  public let isArchived: Bool

  enum CodingKeys: String, CodingKey {
    case id
    case spaceID = "space_id"
    case direction
    case level
    case parentID = "parent_id"
    case name
    case sortOrder = "sort_order"
    case isArchived = "is_archived"
  }
}

public struct CategoryTreeNodeDTO: Codable, Equatable, Hashable, Identifiable, Sendable {
  public let id: String
  public let spaceID: String
  public let direction: String
  public let level: Int
  public let parentID: String?
  public let name: String
  public let sortOrder: Int
  public let isArchived: Bool
  public let children: [CategoryDTO]

  enum CodingKeys: String, CodingKey {
    case id
    case spaceID = "space_id"
    case direction
    case level
    case parentID = "parent_id"
    case name
    case sortOrder = "sort_order"
    case isArchived = "is_archived"
    case children
  }
}

public struct CategoriesResponse: Codable, Equatable, Sendable {
  public let categories: [CategoryDTO]
  public let tree: [CategoryTreeNodeDTO]
}

public struct FlatCategoryOption: Equatable, Hashable, Identifiable, Sendable {
  public let id: String
  public let displayLabel: String
  public let isChild: Bool

  public init(id: String, displayLabel: String, isChild: Bool) {
    self.id = id
    self.displayLabel = displayLabel
    self.isChild = isChild
  }

  public static func flatten(_ tree: [CategoryTreeNodeDTO]) -> [FlatCategoryOption] {
    var options: [FlatCategoryOption] = []
    for parent in tree where !parent.isArchived {
      options.append(FlatCategoryOption(id: parent.id, displayLabel: parent.name, isChild: false))
      for child in parent.children where !child.isArchived {
        options.append(
          FlatCategoryOption(id: child.id, displayLabel: "\(parent.name) / \(child.name)", isChild: true)
        )
      }
    }
    return options
  }
}

public struct BeneficiaryDTO: Codable, Equatable, Hashable, Identifiable, Sendable {
  public let id: String
  public let spaceID: String
  public let name: String
  public let linkedUserID: String?
  public let defaultCategoryID: String?
  public let isArchived: Bool

  enum CodingKeys: String, CodingKey {
    case id
    case spaceID = "space_id"
    case name
    case linkedUserID = "linked_user_id"
    case defaultCategoryID = "default_category_id"
    case isArchived = "is_archived"
  }
}

public struct BeneficiariesResponse: Codable, Equatable, Sendable {
  public let beneficiaries: [BeneficiaryDTO]
}

public struct ConsumableBriefDTO: Codable, Equatable, Hashable, Identifiable, Sendable {
  public let id: String
  public let name: String
  public let unitLabel: String?
  public let unopenedStock: Int
  public let status: String
  public let lowStock: Bool?

  enum CodingKeys: String, CodingKey {
    case id, name, status
    case unitLabel = "unit_label"
    case unopenedStock = "unopened_stock"
    case lowStock = "low_stock"
  }
}

public struct ConsumablesListResponse: Codable, Equatable, Sendable {
  public let today: String
  public let spaceID: String
  public let consumables: [ConsumableBriefDTO]

  enum CodingKeys: String, CodingKey {
    case today
    case spaceID = "space_id"
    case consumables
  }
}

public struct ReviewQueueCountsBreakdown: Codable, Equatable, Sendable {
  public let orderItems: Int
  public let payments: Int
  public let reimbursements: Int
  public let refunds: Int
  public let incomes: Int
  public let sourceConflicts: Int

  enum CodingKeys: String, CodingKey {
    case orderItems = "order_items"
    case payments
    case reimbursements
    case refunds
    case incomes
    case sourceConflicts = "source_conflicts"
  }

  public init(
    orderItems: Int = 0,
    payments: Int = 0,
    reimbursements: Int = 0,
    refunds: Int = 0,
    incomes: Int = 0,
    sourceConflicts: Int = 0
  ) {
    self.orderItems = orderItems
    self.payments = payments
    self.reimbursements = reimbursements
    self.refunds = refunds
    self.incomes = incomes
    self.sourceConflicts = sourceConflicts
  }
}

public struct ReviewQueueCountDTO: Codable, Equatable, Sendable {
  public let spaceID: String
  public let totalCount: Int
  public let counts: ReviewQueueCountsBreakdown

  enum CodingKeys: String, CodingKey {
    case spaceID = "space_id"
    case totalCount = "total_count"
    case counts
  }

  public init(spaceID: String, totalCount: Int, counts: ReviewQueueCountsBreakdown = .init()) {
    self.spaceID = spaceID
    self.totalCount = totalCount
    self.counts = counts
  }
}

public struct SpaceDictionariesSnapshot: Codable, Equatable, Sendable {
  public let accounts: [AccountDTO]
  public let expenseCategories: [CategoryTreeNodeDTO]
  public let incomeCategories: [CategoryTreeNodeDTO]
  public let beneficiaries: [BeneficiaryDTO]
  public let consumables: [ConsumableBriefDTO]

  public init(
    accounts: [AccountDTO] = [],
    expenseCategories: [CategoryTreeNodeDTO] = [],
    incomeCategories: [CategoryTreeNodeDTO] = [],
    beneficiaries: [BeneficiaryDTO] = [],
    consumables: [ConsumableBriefDTO] = []
  ) {
    self.accounts = accounts
    self.expenseCategories = expenseCategories
    self.incomeCategories = incomeCategories
    self.beneficiaries = beneficiaries
    self.consumables = consumables
  }

  public var fundingAccounts: [AccountDTO] {
    accounts.filter { !$0.isArchived && $0.accountKind == .fundingAccount }
  }

  public var paymentChannels: [AccountDTO] {
    accounts.filter { !$0.isArchived && $0.accountKind == .paymentChannel }
  }
}
