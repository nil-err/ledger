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
///
/// Hardened invariants (P0-2 + P1-1 + P1-8 + P1-10 + P1-11):
/// - P0-2: Resets filter/search/preset and cancels in-flight search debounce on logout/subject switch.
/// - P1-8: Immediately clears prior space's balance/items/charts when switching spaces and verifies response `spaceID`.
/// - P1-10: Cancels in-flight `loadMore` task and explicitly resets `isLoadingMore = false` on refresh.
/// - P1-11: Auxiliary endpoints (`review-queue/count`, `beneficiaries`, `consumables`) handle current-gen 401 before degrading.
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
  public private(set) var activeLoadedSpaceID: String?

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
  private var activeLoadMoreTask: Task<Void, Never>?
  private var searchDebounceTask: Task<Void, Never>?
  private var loadedPartition: SubjectPartition?
  private var cancellationHookID: UUID?
  private var spaceChangedHookID: UUID?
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

    self.cancellationHookID = authStore.registerSessionCancellationHook { [weak self] in
      self?.cancelAllTasks()
    }
    // R2 P1-2: Synchronously wipe displayed balances, streams, and filters whenever activeSpaceID changes
    // (including cold-start `/me` discovering membership removal -> reassigned space or `nil`).
    self.spaceChangedHookID = authStore.registerActiveSpaceChangedHook { [weak self] _ in
      self?.resetInMemoryState(resetFilters: true)
    }
  }

  public var activeSpace: SpaceDTO? {
    authStore.activeSession?.activeSpace
  }

  public var reviewBadgeCount: Int {
    reviewCount?.totalCount ?? summary?.needsReviewCount ?? 0
  }

  public func updateReviewCount(_ latest: ReviewQueueCountDTO) {
    guard authStore.activeSession?.activeSpaceID == latest.spaceID else { return }
    reviewCount = latest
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

  public func cancelAllTasks() {
    loadGeneration &+= 1
    activeLoadTask?.cancel()
    activeLoadTask = nil
    activeLoadMoreTask?.cancel()
    activeLoadMoreTask = nil
    searchDebounceTask?.cancel()
    searchDebounceTask = nil
    isRefreshing = false
    isLoadingMore = false
    isInitialLoading = false
  }

  /// Resets in-memory overview state AND subject-scoped filters/search/debounce (P0-2 + P1-8 + P1-10).
  public func resetInMemoryState(resetFilters: Bool = true) {
    cancelAllTasks()
    clearDisplayedSpaceData()
    activeLoadedSpaceID = nil
    if resetFilters {
      loadedPartition = nil
      preset = .thisMonth
      filter = LedgerQueryFilter()
    }
  }

  private func clearDisplayedSpaceData() {
    summary = nil
    items = []
    incomes = []
    orphanRefunds = []
    dictionaries = .init()
    reviewCount = nil
    totalCount = 0
    hasMore = false
    cachedAt = nil
    refreshBannerError = nil
    loadMoreError = nil
  }

  /// P0-2: Subject- and space-aware debounced search so logout/switch cancels pending search immediately.
  public func scheduleSearch(_ query: String, debounceMilliseconds: Int = 320) {
    filter.search = query
    searchDebounceTask?.cancel()
    guard let frozenScope = authStore.currentScope,
          let spaceID = activeSpace?.id
    else {
      return
    }
    searchDebounceTask = Task { @MainActor [weak self] in
      if debounceMilliseconds > 0 {
        try? await Task.sleep(for: .milliseconds(debounceMilliseconds))
      }
      guard let self,
            !Task.isCancelled,
            self.authStore.isCurrentScope(frozenScope),
            self.activeSpace?.id == spaceID
      else {
        return
      }
      await self.refresh(includeDictionaries: false)
    }
  }

  /// Cold-start / Space-switch entry:
  /// - Resets filters when switching subjects (P0-2).
  /// - Immediately wipes displayed balances/streams/charts when switching spaces (P1-8).
  /// - Restores default-month read-only snapshot for the target `(origin, userId, spaceId)` before background refresh.
  public func loadForActiveSpace(forceRefresh: Bool = true) async {
    guard let session = authStore.activeSession, let space = session.activeSpace else {
      resetInMemoryState(resetFilters: true)
      return
    }

    let partition = session.partition
    let didChangeSubject = loadedPartition != nil && loadedPartition != partition
    let didChangeSpace = activeLoadedSpaceID != nil && activeLoadedSpaceID != space.id

    if didChangeSubject {
      resetInMemoryState(resetFilters: true)
    } else if didChangeSpace {
      // P1-8 + R2 P1-2: Immediately clear prior Space's balances, items, charts & ALL filters
      // so switching spaces (or `/me` removing membership) NEVER retains stale totals or filters!
      resetInMemoryState(resetFilters: true)
    }

    loadedPartition = partition
    activeLoadedSpaceID = space.id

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
        if authStore.isCurrentScope(scope),
           authStore.activeSession?.activeSpaceID == space.id,
           cachedOverview.payload.summary.spaceID == space.id,
           cachedOverview.payload.firstPage.spaceID == space.id {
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
      if authStore.isCurrentScope(scope), authStore.activeSession?.activeSpaceID == space.id {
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
    searchDebounceTask?.cancel()
    searchDebounceTask = nil
    filter.search = ""
    filter.categoryID = nil
    filter.fundingAccountID = nil
    filter.channelAccountID = nil
    filter.accountingType = nil
    filter.excludeNeedsReview = false
    await refresh(includeDictionaries: false)
  }

  /// Generation-guarded refresh:
  /// - Cancels any in-flight `loadMore` task and resets `isLoadingMore = false` (P1-10).
  /// - Verifies `spaceID` on response before mutating state (P1-8).
  /// - Never swallows current-gen `401 session_expired` on auxiliary requests (P1-11).
  public func refresh(includeDictionaries: Bool = false) async {
    guard let session = authStore.activeSession, let space = session.activeSpace else {
      resetInMemoryState(resetFilters: true)
      return
    }

    loadGeneration &+= 1
    let gen = loadGeneration
    activeLoadTask?.cancel()
    // P1-10: Cancel in-flight pagination and explicitly clear `isLoadingMore` so pagination can never deadlock!
    activeLoadMoreTask?.cancel()
    activeLoadMoreTask = nil
    isLoadingMore = false
    loadMoreError = nil

    let frozenScope = session.scope
    let targetSpaceID = space.id
    let currentFilter = filter
    let isDefaultSnapshotEligible = (preset == .thisMonth && !currentFilter.hasActiveFilters && currentFilter.recordType == .expenses)

    isRefreshing = true
    isInitialLoading = !hasAnyLoadedData
    refreshBannerError = nil

    let task = Task { @MainActor [weak self] in
      guard let self else { return }
      defer {
        if gen == self.loadGeneration {
          self.isRefreshing = false
          self.isInitialLoading = false
        }
      }

      // P1-1: Freeze scope before awaiting any in-flight token rotation!
      let creds: LedgerAPIClient.RequestCredentials
      do {
        creds = try await self.authStore.resolveActiveCredentials(forFrozenScope: frozenScope)
      } catch {
        return
      }

      guard gen == self.loadGeneration,
            self.authStore.isCurrentScope(frozenScope),
            self.authStore.activeSession?.activeSpaceID == targetSpaceID,
            !Task.isCancelled
      else {
        return
      }

      do {
        async let summaryReq = self.api.fetchSpendingSummary(
          spaceID: targetSpaceID,
          filter: currentFilter,
          credentials: creds
        )
        async let ledgerReq = self.api.fetchLedger(
          spaceID: targetSpaceID,
          filter: currentFilter,
          limit: self.pageSize,
          offset: 0,
          credentials: creds
        )
        // P1-11: Do NOT use `try?` — explicitly handle valid 401 session_expired before degrading non-auth errors!
        async let reviewReq: ReviewQueueCountDTO? = self.executeAuxiliary(credentials: creds) {
          try await self.api.fetchReviewQueueCount(spaceID: targetSpaceID, credentials: creds)
        }

        let freshSummary = try await summaryReq
        let freshLedger = try await ledgerReq
        let freshReview = await reviewReq

        // C1 + P1-8: Discard late responses if account, space, or filter changed, or if response spaceID mismatches!
        guard gen == self.loadGeneration,
              self.authStore.isCurrentScope(frozenScope),
              self.authStore.activeSession?.activeSpaceID == targetSpaceID,
              freshSummary.spaceID == targetSpaceID,
              freshLedger.spaceID == targetSpaceID,
              !Task.isCancelled
        else {
          return
        }

        self.summary = freshSummary
        self.applyFirstPage(freshLedger, recordType: currentFilter.recordType)
        if let freshReview, freshReview.spaceID == targetSpaceID {
          self.reviewCount = freshReview
        }
        self.cachedAt = self.clock()
        self.refreshBannerError = nil

        if isDefaultSnapshotEligible {
          let payload = OverviewCachePayload(
            summary: freshSummary,
            firstPage: freshLedger,
            reviewCount: (freshReview?.spaceID == targetSpaceID ? freshReview : self.reviewCount)
          )
          _ = await self.snapshotStore.save(
            payload,
            name: "overview_default",
            spaceID: targetSpaceID,
            scope: frozenScope,
            now: self.clock()
          )
        }

        if includeDictionaries || self.dictionaries.accounts.isEmpty {
          await self.refreshDictionaries(spaceID: targetSpaceID, credentials: creds, gen: gen)
        }
      } catch let error as LedgerAPIError {
        guard !Task.isCancelled, gen == self.loadGeneration else { return }
        if error.isSessionInvalidated {
          await self.authStore.handlePassiveSessionInvalidation(for: creds, error: error)
        } else if self.authStore.isCurrentScope(frozenScope),
                  self.authStore.activeSession?.activeSpaceID == targetSpaceID {
          self.refreshBannerError = error.localizedDescription
        }
      } catch is CancellationError {
        return
      } catch {
        guard gen == self.loadGeneration else { return }
        if self.authStore.isCurrentScope(frozenScope),
           self.authStore.activeSession?.activeSpaceID == targetSpaceID {
          self.refreshBannerError = error.localizedDescription
        }
      }
    }

    activeLoadTask = task
    await task.value
  }

  public func loadDictionariesIfNeeded() async {
    guard let session = authStore.activeSession, let space = session.activeSpace else { return }
    let gen = loadGeneration
    guard let creds = try? await authStore.resolveActiveCredentials(forFrozenScope: session.scope) else { return }
    await refreshDictionaries(spaceID: space.id, credentials: creds, gen: gen)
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
      // P1-11: Never swallow current-gen 401 session_expired with `try?`!
      async let beneficiariesReq: [BeneficiaryDTO]? = executeAuxiliary(credentials: credentials) {
        try await self.api.fetchBeneficiaries(spaceID: spaceID, includeArchived: false, credentials: credentials)
      }
      async let consumablesReq: [ConsumableBriefDTO]? = executeAuxiliary(credentials: credentials) {
        try await self.api.fetchActiveConsumables(spaceID: spaceID, credentials: credentials)
      }

      let accounts = try await accountsReq
      let expCats = try await expCatsReq
      let incCats = try await incCatsReq
      let beneficiaries = (await beneficiariesReq) ?? []
      let consumables = (await consumablesReq) ?? []

      guard gen == loadGeneration,
            authStore.isCurrentScope(credentials.scope),
            authStore.activeSession?.activeSpaceID == spaceID
      else {
        return
      }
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
      await authStore.handlePassiveSessionInvalidation(for: credentials, error: error)
    } catch {
      // Retain cached dictionaries if offline.
    }
  }

  /// P1-11: Shared auxiliary call wrapper — handles current-gen/tokenVersion 401 before degrading non-auth failures.
  private func executeAuxiliary<T: Sendable>(
    credentials: LedgerAPIClient.RequestCredentials,
    operation: () async throws -> T
  ) async -> T? {
    do {
      return try await operation()
    } catch let error as LedgerAPIError {
      if error.isSessionInvalidated {
        await authStore.handlePassiveSessionInvalidation(for: credentials, error: error)
      }
      return nil
    } catch {
      return nil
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
    let frozenScope = session.scope
    let targetSpaceID = space.id
    let currentFilter = filter
    let nextOffset: Int
    switch currentFilter.recordType {
    case .expenses: nextOffset = items.count
    case .incomes: nextOffset = incomes.count
    case .orphanRefunds: nextOffset = orphanRefunds.count
    }

    isLoadingMore = true
    loadMoreError = nil

    let task = Task { @MainActor [weak self] in
      guard let self else { return }
      defer {
        if gen == self.loadGeneration {
          self.isLoadingMore = false
          self.activeLoadMoreTask = nil
        }
      }

      let creds: LedgerAPIClient.RequestCredentials
      do {
        creds = try await self.authStore.resolveActiveCredentials(forFrozenScope: frozenScope)
      } catch {
        return
      }
      guard gen == self.loadGeneration,
            self.authStore.isCurrentScope(frozenScope),
            self.authStore.activeSession?.activeSpaceID == targetSpaceID,
            !Task.isCancelled
      else {
        return
      }

      do {
        let page = try await self.api.fetchLedger(
          spaceID: targetSpaceID,
          filter: currentFilter,
          limit: self.pageSize,
          offset: nextOffset,
          credentials: creds
        )
        guard gen == self.loadGeneration,
              self.authStore.isCurrentScope(frozenScope),
              self.authStore.activeSession?.activeSpaceID == targetSpaceID,
              page.spaceID == targetSpaceID,
              !Task.isCancelled
        else {
          return
        }
        self.appendPage(page, recordType: currentFilter.recordType)
      } catch let error as LedgerAPIError {
        guard !Task.isCancelled, gen == self.loadGeneration else { return }
        if error.isSessionInvalidated {
          await self.authStore.handlePassiveSessionInvalidation(for: creds, error: error)
        } else {
          self.loadMoreError = error.localizedDescription
        }
      } catch is CancellationError {
        return
      } catch {
        guard gen == self.loadGeneration else { return }
        self.loadMoreError = error.localizedDescription
      }
    }

    activeLoadMoreTask = task
    await task.value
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
