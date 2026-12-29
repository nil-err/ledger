import Foundation
import Observation

public struct DailySpendingPoint: Identifiable, Equatable, Sendable {
  public var id: String { date }
  public let date: String
  public let shortLabel: String
  public let dailyExpenseCents: Int64
  public let itemCount: Int

  public init(date: String, shortLabel: String, dailyExpenseCents: Int64, itemCount: Int) {
    self.date = date
    self.shortLabel = shortLabel
    self.dailyExpenseCents = dailyExpenseCents
    self.itemCount = itemCount
  }
}

/// Manages Overview KPIs, Swift Charts data, ledger stream infinite pagination, dictionaries,
/// review queue badge count, and SWR snapshot-first cold start with generation-guarded concurrency.
@MainActor
@Observable
public final class OverviewStore {
  public let authStore: AuthSessionStore
  public let api: LedgerAPIClient
  public let snapshotStore: SnapshotStore
  public let clock: @Sendable () -> Date

  public private(set) var summary: SpendingSummaryDTO?
  public private(set) var items: [LedgerItemDTO] = []
  public private(set) var incomes: [IncomeItemDTO] = []
  public private(set) var orphanRefunds: [OrphanRefundDTO] = []
  public private(set) var dictionaries: SpaceDictionariesSnapshot = .init()
  public private(set) var reviewCount: ReviewQueueCountDTO?

  public var preset: DateRangePreset = .thisMonth
  public var filter: LedgerQueryFilter = .init()
  public private(set) var totalCount: Int = 0
  public private(set) var hasMore: Bool = false

  public private(set) var isRefreshing: Bool = false
  public private(set) var isLoadingMore: Bool = false
  public private(set) var isInitialLoading: Bool = false
  public private(set) var cachedAt: Date?
  public private(set) var refreshBannerError: String?
  public private(set) var loadMoreError: String?

  private var loadGeneration: UInt64 = 0
  private var activeLoadTask: Task<Void, Never>?
  private let pageSize: Int = 50

  public init(
    authStore: AuthSessionStore,
    api: LedgerAPIClient? = nil,
    snapshotStore: SnapshotStore? = nil,
    clock: (@Sendable () -> Date)? = nil
  ) {
    self.authStore = authStore
    self.api = api ?? authStore.api
    self.snapshotStore = snapshotStore ?? authStore.snapshotStore
    self.clock = clock ?? authStore.clock
  }

  public var activeSpace: SpaceDTO? {
    authStore.activeSession?.activeSpace
  }

  public var reviewBadgeCount: Int {
    reviewCount?.totalCount ?? summary?.needsReviewCount ?? 0
  }

  public var hasAnyLoadedData: Bool {
    summary != nil || !items.isEmpty || !incomes.isEmpty || !orphanRefunds.isEmpty
  }

  /// Pure `Int64` daily spending trend derived from loaded expense items (excluding fixed assets).
  public var dailySpendingTrend: [DailySpendingPoint] {
    var buckets: [String: (cents: Int64, count: Int)] = [:]
    for item in items where item.accountingType != .assetPurchase {
      let existing = buckets[item.paidOn] ?? (0, 0)
      buckets[item.paidOn] = (existing.cents + item.netBaseCents, existing.count + 1)
    }
    let tz = activeSpace?.timezone ?? "Asia/Shanghai"
    let now = clock()
    return buckets.keys.sorted().map { date in
      let entry = buckets[date]!
      return DailySpendingPoint(
        date: date,
        shortLabel: SpaceDateHelper.shortDisplayDate(date, now: now, timezoneIdentifier: tz),
        dailyExpenseCents: entry.cents,
        itemCount: entry.count
      )
    }
  }

  public func elapsedDaysInCurrentRange() -> Int {
    let tz = activeSpace?.timezone ?? "Asia/Shanghai"
    let now = clock()
    let from = filter.dateFrom ?? SpaceDateHelper.range(for: .thisMonth, now: now, timezoneIdentifier: tz).from
    let to = filter.dateTo ?? SpaceDateHelper.range(for: .thisMonth, now: now, timezoneIdentifier: tz).to
    return SpaceDateHelper.elapsedDays(from: from, to: to, now: now, timezoneIdentifier: tz)
  }

  /// Resets in-memory overview state immediately upon logout or session switch (prevents cross-user flash).
  public func resetInMemoryState() {
    loadGeneration &+= 1
    activeLoadTask?.cancel()
    activeLoadTask = nil
    summary = nil
    items = []
    incomes = []
    orphanRefunds = []
    dictionaries = .init()
    reviewCount = nil
    totalCount = 0
    hasMore = false
    isRefreshing = false
    isLoadingMore = false
    isInitialLoading = false
    cachedAt = nil
    refreshBannerError = nil
    loadMoreError = nil
  }

  /// Cold-start / Space-switch entry: restores default-month read-only snapshot first, then refreshes in background.
  public func loadForActiveSpace(forceRefresh: Bool = true) async {
    guard let session = authStore.activeSession, let space = session.activeSpace else {
      resetInMemoryState()
      return
    }

    let range = SpaceDateHelper.range(for: preset, now: clock(), timezoneIdentifier: space.timezone)
    if filter.dateFrom == nil || filter.dateTo == nil || preset != .custom {
      filter.dateFrom = range.from
      filter.dateTo = range.to
    }

    let scope = session.scope
    // 1. Read-only snapshot instant hydration (strictly scoped by origin + userId + sessionGen + spaceId)
    if preset == .thisMonth && !filter.hasActiveFilters && filter.recordType == .expenses {
      if let cachedOverview = await snapshotStore.load(
        OverviewCachePayload.self,
        name: "overview_default",
        spaceID: space.id,
        scope: scope
      ) {
        if authStore.isCurrentScope(scope) {
          summary = cachedOverview.payload.summary
          items = cachedOverview.payload.firstPage.items
          totalCount = cachedOverview.payload.firstPage.totalCount
          hasMore = cachedOverview.payload.firstPage.hasMore
          reviewCount = cachedOverview.payload.reviewCount
          cachedAt = cachedOverview.cachedAt
        }
      }
    }

    if let cachedDicts = await snapshotStore.load(
      SpaceDictionariesSnapshot.self,
      name: "dictionaries",
      spaceID: space.id,
      scope: scope
    ) {
      if authStore.isCurrentScope(scope) {
        dictionaries = cachedDicts.payload
      }
    }

    if forceRefresh {
      await refresh(includeDictionaries: true)
    }
  }

  public func applyPreset(_ next: DateRangePreset) async {
    preset = next
    if let space = activeSpace, next != .custom {
      let range = SpaceDateHelper.range(for: next, now: clock(), timezoneIdentifier: space.timezone)
      filter.dateFrom = range.from
      filter.dateTo = range.to
    }
    await refresh(includeDictionaries: false)
  }

  public func applyRecordType(_ next: LedgerRecordType) async {
    guard filter.recordType != next else { return }
    filter.recordType = next
    await refresh(includeDictionaries: false)
  }

  public func toggleCategoryFilter(_ categoryID: String) async {
    if filter.categoryID == categoryID {
      filter.categoryID = nil
    } else {
      filter.categoryID = categoryID
    }
    await refresh(includeDictionaries: false)
  }

  public func clearAllFilters() async {
    filter.search = ""
    filter.categoryID = nil
    filter.fundingAccountID = nil
    filter.channelAccountID = nil
    filter.accountingType = nil
    filter.excludeNeedsReview = false
    await refresh(includeDictionaries: false)
  }

  /// Generation-guarded refresh (never clears existing rows prior to response; shows 2pt top progress bar).
  public func refresh(includeDictionaries: Bool = false) async {
    guard let session = authStore.activeSession, let space = session.activeSpace else {
      resetInMemoryState()
      return
    }

    loadGeneration &+= 1
    let gen = loadGeneration
    activeLoadTask?.cancel()

    let creds = session.credentials
    let currentFilter = filter
    let isDefaultSnapshotEligible = (preset == .thisMonth && !currentFilter.hasActiveFilters && currentFilter.recordType == .expenses)

    isRefreshing = true
    isInitialLoading = !hasAnyLoadedData
    refreshBannerError = nil
    loadMoreError = nil

    let task = Task { @MainActor [weak self] in
      guard let self else { return }
      defer {
        if gen == self.loadGeneration {
          self.isRefreshing = false
          self.isInitialLoading = false
        }
      }

      do {
        async let summaryReq = self.api.fetchSpendingSummary(
          spaceID: space.id,
          filter: currentFilter,
          credentials: creds
        )
        async let ledgerReq = self.api.fetchLedger(
          spaceID: space.id,
          filter: currentFilter,
          limit: self.pageSize,
          offset: 0,
          credentials: creds
        )
        async let reviewReq = self.api.fetchReviewQueueCount(
          spaceID: space.id,
          credentials: creds
        )

        let freshSummary = try await summaryReq
        let freshLedger = try await ledgerReq
        let freshReview = try? await reviewReq

        // C1 + Generation guard: discard late responses if user switched account/space/filter!
        guard gen == self.loadGeneration,
              self.authStore.isCurrentScope(creds.scope),
              !Task.isCancelled
        else {
          return
        }

        self.summary = freshSummary
        self.applyFirstPage(freshLedger, recordType: currentFilter.recordType)
        if let freshReview {
          self.reviewCount = freshReview
        }
        self.cachedAt = self.clock()
        self.refreshBannerError = nil

        if isDefaultSnapshotEligible {
          let payload = OverviewCachePayload(
            summary: freshSummary,
            firstPage: freshLedger,
            reviewCount: freshReview ?? self.reviewCount
          )
          _ = await self.snapshotStore.save(
            payload,
            name: "overview_default",
            spaceID: space.id,
            scope: creds.scope,
            now: self.clock()
          )
        }

        if includeDictionaries || self.dictionaries.accounts.isEmpty {
          await self.refreshDictionaries(spaceID: space.id, credentials: creds, gen: gen)
        }
      } catch let error as LedgerAPIError {
        guard gen == self.loadGeneration else { return }
        if error.isSessionInvalidated {
          await self.authStore.handlePassiveSessionInvalidation(for: creds.scope, error: error)
        } else {
          // Network or non-auth error: keep read-only snapshot visible and show mild top banner!
          self.refreshBannerError = error.localizedDescription
        }
      } catch is CancellationError {
        return
      } catch {
        guard gen == self.loadGeneration else { return }
        self.refreshBannerError = error.localizedDescription
      }
    }

    activeLoadTask = task
    await task.value
  }

  public func loadDictionariesIfNeeded() async {
    guard let session = authStore.activeSession, let space = session.activeSpace else { return }
    let gen = loadGeneration
    await refreshDictionaries(spaceID: space.id, credentials: session.credentials, gen: gen)
  }

  private func refreshDictionaries(
    spaceID: String,
    credentials: LedgerAPIClient.RequestCredentials,
    gen: UInt64
  ) async {
    do {
      async let accountsReq = api.fetchAccounts(spaceID: spaceID, includeArchived: false, credentials: credentials)
      async let expCatsReq = api.fetchCategories(spaceID: spaceID, direction: "expense", includeArchived: false, credentials: credentials)
      async let incCatsReq = api.fetchCategories(spaceID: spaceID, direction: "income", includeArchived: false, credentials: credentials)
      async let beneficiariesReq = api.fetchBeneficiaries(spaceID: spaceID, includeArchived: false, credentials: credentials)
      async let consumablesReq = api.fetchActiveConsumables(spaceID: spaceID, credentials: credentials)

      let accounts = try await accountsReq
      let expCats = try await expCatsReq
      let incCats = try await incCatsReq
      let beneficiaries = (try? await beneficiariesReq) ?? []
      let consumables = (try? await consumablesReq) ?? []

      guard gen == loadGeneration, authStore.isCurrentScope(credentials.scope) else { return }
      let snapshot = SpaceDictionariesSnapshot(
        accounts: accounts,
        expenseCategories: expCats,
        incomeCategories: incCats,
        beneficiaries: beneficiaries,
        consumables: consumables
      )
      dictionaries = snapshot
      _ = await snapshotStore.save(
        snapshot,
        name: "dictionaries",
        spaceID: spaceID,
        scope: credentials.scope,
        now: clock()
      )
    } catch let error as LedgerAPIError where error.isSessionInvalidated {
      await authStore.handlePassiveSessionInvalidation(for: credentials.scope, error: error)
    } catch {
      // Retain cached dictionaries if offline.
    }
  }

  /// Auto infinite pagination triggered when the user scrolls near the bottom 5 rows.
  public func loadMoreIfNeeded(currentIndex: Int, totalLoaded: Int) async {
    guard hasMore, !isLoadingMore, !isRefreshing else { return }
    guard totalLoaded > 0, currentIndex >= max(0, totalLoaded - 5) else { return }
    await loadMore()
  }

  public func loadMore() async {
    guard hasMore, !isLoadingMore,
          let session = authStore.activeSession,
          let space = session.activeSpace
    else {
      return
    }

    let gen = loadGeneration
    let creds = session.credentials
    let currentFilter = filter
    let nextOffset: Int
    switch currentFilter.recordType {
    case .expenses: nextOffset = items.count
    case .incomes: nextOffset = incomes.count
    case .orphanRefunds: nextOffset = orphanRefunds.count
    }

    isLoadingMore = true
    loadMoreError = nil
    defer {
      if gen == loadGeneration {
        isLoadingMore = false
      }
    }

    do {
      let page = try await api.fetchLedger(
        spaceID: space.id,
        filter: currentFilter,
        limit: pageSize,
        offset: nextOffset,
        credentials: creds
      )
      guard gen == loadGeneration, authStore.isCurrentScope(creds.scope) else { return }
      appendPage(page, recordType: currentFilter.recordType)
    } catch let error as LedgerAPIError {
      guard gen == loadGeneration else { return }
      if error.isSessionInvalidated {
        await authStore.handlePassiveSessionInvalidation(for: creds.scope, error: error)
      } else {
        loadMoreError = error.localizedDescription
      }
    } catch {
      guard gen == loadGeneration else { return }
      loadMoreError = error.localizedDescription
    }
  }

  private func applyFirstPage(_ page: QueryLedgerResponse, recordType: LedgerRecordType) {
    totalCount = page.totalCount
    hasMore = page.hasMore
    switch recordType {
    case .expenses:
      items = page.items
    case .incomes:
      incomes = page.incomes ?? []
    case .orphanRefunds:
      orphanRefunds = page.orphanRefunds ?? []
    }
  }

  private func appendPage(_ page: QueryLedgerResponse, recordType: LedgerRecordType) {
    totalCount = page.totalCount
    hasMore = page.hasMore
    switch recordType {
    case .expenses:
      let existingIDs = Set(items.map(\.id))
      items.append(contentsOf: page.items.filter { !existingIDs.contains($0.id) })
    case .incomes:
      let existingIDs = Set(incomes.map(\.id))
      incomes.append(contentsOf: (page.incomes ?? []).filter { !existingIDs.contains($0.id) })
    case .orphanRefunds:
      let existingIDs = Set(orphanRefunds.map(\.id))
      orphanRefunds.append(contentsOf: (page.orphanRefunds ?? []).filter { !existingIDs.contains($0.id) })
    }
  }
}
