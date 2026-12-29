import Foundation
import Observation

/// Partitioned key for pending weak-network consumable idempotency keys (P1-3).
/// Preserved across space switches within the same `(SubjectPartition)` and cleared strictly on
/// logout/subject destruction or exact value match (`storedKey == submittedKey`).
public struct ConsumablePendingKeyScope: Hashable, Sendable {
  public let partition: SubjectPartition
  public let spaceID: String
  public let consumableKey: String

  public init(partition: SubjectPartition, spaceID: String, consumableKey: String) {
    self.partition = partition
    self.spaceID = spaceID
    self.consumableKey = consumableKey
  }
}

/// Manages Daily Consumables list, SWR snapshot cache (`consumables.json`), detail logs,
/// unclaimed purchase claiming, and idempotent lifecycle mutations (`restock` / `open` / `finish` /
/// `create` / `claim` / `calibrate` / `archive` / `restore`) with partitioned stable client
/// `idempotency_key` preservation across retries & space switches until confirmed.
@MainActor
@Observable
public final class ConsumablesStore {
  public let authStore: AuthSessionStore
  public let api: LedgerAPIClient
  public let snapshotStore: SnapshotStore
  public let clock: @Sendable () -> Date

  public private(set) var consumables: [ConsumableDTO] = []
  public private(set) var unclaimed: [UnclaimedConsumablePurchaseDTO] = []
  public private(set) var summary: ConsumableSummaryDTO = .init()
  public private(set) var serverToday: String = ""

  public var statusFilter: ConsumableStatusFilter = .active
  public var searchText: String = ""

  public private(set) var selectedDetail: ConsumableDetailResponse?
  public private(set) var isLoading: Bool = false
  public private(set) var isLoadingDetail: Bool = false
  public private(set) var isSubmitting: Bool = false
  public private(set) var errorMessage: String?

  public var onDataMutated: (() async -> Void)?

  /// Stable `idempotency_key` table partitioned by `(SubjectPartition, spaceID, consumableKey)` (P1-3).
  private var pendingIdempotencyKeys: [ConsumablePendingKeyScope: String] = [:]
  private var loadGeneration: UInt64 = 0
  private var activeLoadTask: Task<Void, Never>?
  private var cancellationHookID: UUID?
  private var spaceChangedHookID: UUID?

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

    // Logout / session cancellation clears pending keys for the departing subject; space switch preserves them (P1-3).
    self.cancellationHookID = authStore.registerSessionCancellationHook { [weak self] in
      self?.resetInMemoryState(clearPendingKeys: true)
    }
    self.spaceChangedHookID = authStore.registerActiveSpaceChangedHook { [weak self] _ in
      self?.resetInMemoryState(clearPendingKeys: false)
    }
  }

  public var filteredConsumables: [ConsumableDTO] {
    let query = searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    return consumables.filter { item in
      switch statusFilter {
      case .all: break
      case .active:
        guard item.isActive else { return false }
      case .low:
        guard item.lowStock else { return false }
      case .archived:
        guard item.status == "archived" else { return false }
      }
      if !query.isEmpty {
        let haystack = [item.name, item.category ?? "", item.unitLabel ?? "", item.notes ?? ""]
          .joined(separator: " ")
          .lowercased()
        if !haystack.contains(query) {
          return false
        }
      }
      return true
    }
  }

  /// Returns an existing pending `idempotency_key` for `(partition, spaceID, consumableKey)` or creates & caches a new one.
  public func stableIdempotencyKey(
    partition: SubjectPartition,
    spaceID: String,
    consumableKey: String
  ) -> String {
    let scopeKey = ConsumablePendingKeyScope(partition: partition, spaceID: spaceID, consumableKey: consumableKey)
    if let existing = pendingIdempotencyKeys[scopeKey] {
      return existing
    }
    let fresh = "app_cons_\(UUID().uuidString.lowercased())"
    pendingIdempotencyKeys[scopeKey] = fresh
    return fresh
  }

  /// Stores an explicit pending key for `(partition, spaceID, consumableKey)` (useful for retry continuity tests).
  public func setPendingIdempotencyKey(
    _ key: String,
    partition: SubjectPartition,
    spaceID: String,
    consumableKey: String
  ) {
    let scopeKey = ConsumablePendingKeyScope(partition: partition, spaceID: spaceID, consumableKey: consumableKey)
    pendingIdempotencyKeys[scopeKey] = key
  }

  /// P1-3 Compare-and-delete: ONLY clears the pending key if `storedKey == submittedKey`, preventing
  /// a late/stale response from deleting a newer subsequent operation's key!
  public func clearIdempotencyKeyIfMatching(
    partition: SubjectPartition,
    spaceID: String,
    consumableKey: String,
    submittedKey: String
  ) {
    let scopeKey = ConsumablePendingKeyScope(partition: partition, spaceID: spaceID, consumableKey: consumableKey)
    if pendingIdempotencyKeys[scopeKey] == submittedKey {
      pendingIdempotencyKeys.removeValue(forKey: scopeKey)
    }
  }

  public func clearPendingKeys(for partition: SubjectPartition) {
    pendingIdempotencyKeys = pendingIdempotencyKeys.filter { $0.key.partition != partition }
  }

  public func pendingKeyCount(partition: SubjectPartition? = nil, spaceID: String? = nil) -> Int {
    pendingIdempotencyKeys.keys.filter { key in
      if let partition, key.partition != partition { return false }
      if let spaceID, key.spaceID != spaceID { return false }
      return true
    }.count
  }

  public func cancelAllTasks() {
    loadGeneration &+= 1
    activeLoadTask?.cancel()
    activeLoadTask = nil
    isLoading = false
    isLoadingDetail = false
    isSubmitting = false
  }

  public func resetInMemoryState(clearPendingKeys: Bool = true) {
    cancelAllTasks()
    consumables = []
    unclaimed = []
    summary = .init()
    serverToday = ""
    statusFilter = .active
    searchText = ""
    selectedDetail = nil
    errorMessage = nil
    if clearPendingKeys {
      pendingIdempotencyKeys.removeAll()
    }
  }

  public func loadForActiveSpace(forceRefresh: Bool = true) async {
    guard let session = authStore.activeSession, let space = session.activeSpace else {
      resetInMemoryState()
      return
    }
    let scope = session.scope
    let spaceID = space.id

    if let cached = await snapshotStore.load(
      ConsumablesFullListResponse.self,
      name: "consumables",
      spaceID: spaceID,
      scope: scope
    ) {
      if authStore.isCurrentScope(scope),
         authStore.activeSession?.activeSpaceID == spaceID,
         cached.payload.spaceID == spaceID {
        consumables = cached.payload.consumables
        unclaimed = cached.payload.unclaimed
        summary = cached.payload.summary
        serverToday = cached.payload.today
      }
    }

    if forceRefresh {
      await refresh()
    }
  }

  public func refresh() async {
    guard let session = authStore.activeSession, let space = session.activeSpace else {
      resetInMemoryState()
      return
    }

    loadGeneration &+= 1
    let gen = loadGeneration
    activeLoadTask?.cancel()

    let frozenScope = session.scope
    let targetSpaceID = space.id
    isLoading = true
    errorMessage = nil

    let task = Task { @MainActor [weak self] in
      guard let self else { return }
      defer {
        if gen == self.loadGeneration {
          self.isLoading = false
        }
      }

      let creds: LedgerAPIClient.RequestCredentials
      do {
        creds = try await self.authStore.resolveActiveCredentials(forFrozenScope: frozenScope)
      } catch {
        return
      }
      guard !Task.isCancelled,
            gen == self.loadGeneration,
            self.authStore.isCurrentScope(frozenScope),
            self.authStore.activeSession?.activeSpaceID == targetSpaceID
      else {
        return
      }

      do {
        let fetched = try await self.api.listConsumablesFull(
          spaceID: targetSpaceID,
          status: .all,
          credentials: creds
        )
        guard !Task.isCancelled,
              gen == self.loadGeneration,
              self.authStore.isCurrentScope(frozenScope),
              self.authStore.activeSession?.activeSpaceID == targetSpaceID,
              fetched.spaceID == targetSpaceID
        else {
          return
        }
        self.consumables = fetched.consumables
        self.unclaimed = fetched.unclaimed
        self.summary = fetched.summary
        self.serverToday = fetched.today
        self.errorMessage = nil
        _ = await self.snapshotStore.save(
          fetched,
          name: "consumables",
          spaceID: targetSpaceID,
          scope: frozenScope,
          now: self.clock()
        )
      } catch let error as LedgerAPIError {
        guard !Task.isCancelled, gen == self.loadGeneration else { return }
        if error.isSessionInvalidated {
          await self.authStore.handlePassiveSessionInvalidation(for: creds, error: error)
        } else if self.authStore.isCurrentScope(frozenScope),
                  self.authStore.activeSession?.activeSpaceID == targetSpaceID {
          self.errorMessage = error.localizedDescription
        }
      } catch is CancellationError {
        return
      } catch {
        guard !Task.isCancelled, gen == self.loadGeneration else { return }
        if self.authStore.isCurrentScope(frozenScope),
           self.authStore.activeSession?.activeSpaceID == targetSpaceID {
          self.errorMessage = error.localizedDescription
        }
      }
    }

    activeLoadTask = task
    await task.value
  }

  public func loadDetail(consumableID: String) async {
    guard let session = authStore.activeSession, let space = session.activeSpace else { return }
    let frozenScope = session.scope
    let targetSpaceID = space.id
    let creds: LedgerAPIClient.RequestCredentials
    do {
      creds = try await authStore.resolveActiveCredentials(forFrozenScope: frozenScope)
    } catch {
      return
    }
    guard !Task.isCancelled,
          authStore.isCurrentScope(frozenScope),
          authStore.activeSession?.activeSpaceID == targetSpaceID
    else {
      return
    }

    isLoadingDetail = true
    errorMessage = nil
    defer { isLoadingDetail = false }

    do {
      let detail = try await api.getConsumableDetail(
        spaceID: targetSpaceID,
        consumableID: consumableID,
        credentials: creds
      )
      guard !Task.isCancelled,
            authStore.isCurrentScope(frozenScope),
            authStore.activeSession?.activeSpaceID == targetSpaceID,
            detail.consumable.spaceID == targetSpaceID
      else {
        return
      }
      selectedDetail = detail
    } catch let error as LedgerAPIError {
      guard !Task.isCancelled else { return }
      if error.isSessionInvalidated {
        await authStore.handlePassiveSessionInvalidation(for: creds, error: error)
      } else if authStore.isCurrentScope(frozenScope),
                authStore.activeSession?.activeSpaceID == targetSpaceID {
        errorMessage = error.localizedDescription
      }
    } catch {
      if authStore.isCurrentScope(frozenScope),
         authStore.activeSession?.activeSpaceID == targetSpaceID {
        errorMessage = error.localizedDescription
      }
    }
  }

  // MARK: - Idempotent Lifecycle Commands

  @discardableResult
  public func createConsumable(
    name: String,
    unitLabel: String?,
    category: String?,
    notes: String?,
    lowStockThreshold: Int,
    unopenedStock: Int,
    boundScope: SessionScope,
    boundSpaceID: String
  ) async -> Bool {
    let consumableKey = "create:\(name):\(unopenedStock):\(lowStockThreshold)"
    let key = stableIdempotencyKey(partition: boundScope.partition, spaceID: boundSpaceID, consumableKey: consumableKey)
    let payload = CreateConsumableRequest(
      idempotencyKey: key,
      name: name,
      unitLabel: unitLabel,
      category: category,
      notes: notes,
      lowStockThreshold: lowStockThreshold,
      unopenedStock: unopenedStock
    )
    return await executeCommand(
      consumableKey: consumableKey,
      submittedKey: key,
      payload: payload,
      detailIDToReload: nil,
      boundScope: boundScope,
      boundSpaceID: boundSpaceID
    )
  }

  @discardableResult
  public func restock(
    consumableID: String,
    quantity: Int,
    boundScope: SessionScope,
    boundSpaceID: String,
    explicitIdempotencyKey: String? = nil
  ) async -> Bool {
    let consumableKey = "restock:\(consumableID):\(quantity)"
    let key = explicitIdempotencyKey ?? stableIdempotencyKey(
      partition: boundScope.partition,
      spaceID: boundSpaceID,
      consumableKey: consumableKey
    )
    let payload = RestockConsumableRequest(
      idempotencyKey: key,
      consumableID: consumableID,
      quantity: quantity
    )
    return await executeCommand(
      consumableKey: consumableKey,
      submittedKey: key,
      payload: payload,
      detailIDToReload: consumableID,
      boundScope: boundScope,
      boundSpaceID: boundSpaceID
    )
  }

  @discardableResult
  public func openUnit(
    consumableID: String,
    occurredOn: String? = nil,
    boundScope: SessionScope? = nil,
    boundSpaceID: String? = nil
  ) async -> Bool {
    guard let session = authStore.activeSession, let space = session.activeSpace else { return false }
    let scope = boundScope ?? session.scope
    let spaceID = boundSpaceID ?? space.id
    let consumableKey = "open:\(consumableID):\(occurredOn ?? serverToday)"
    let key = stableIdempotencyKey(partition: scope.partition, spaceID: spaceID, consumableKey: consumableKey)
    let payload = LifecycleConsumableRequest(
      action: "open",
      idempotencyKey: key,
      consumableID: consumableID,
      occurredOn: occurredOn
    )
    return await executeCommand(
      consumableKey: consumableKey,
      submittedKey: key,
      payload: payload,
      detailIDToReload: consumableID,
      boundScope: scope,
      boundSpaceID: spaceID
    )
  }

  @discardableResult
  public func finishUnit(
    consumableID: String,
    occurredOn: String? = nil,
    boundScope: SessionScope? = nil,
    boundSpaceID: String? = nil
  ) async -> Bool {
    guard let session = authStore.activeSession, let space = session.activeSpace else { return false }
    let scope = boundScope ?? session.scope
    let spaceID = boundSpaceID ?? space.id
    let consumableKey = "finish:\(consumableID):\(occurredOn ?? serverToday)"
    let key = stableIdempotencyKey(partition: scope.partition, spaceID: spaceID, consumableKey: consumableKey)
    let payload = LifecycleConsumableRequest(
      action: "finish",
      idempotencyKey: key,
      consumableID: consumableID,
      occurredOn: occurredOn
    )
    return await executeCommand(
      consumableKey: consumableKey,
      submittedKey: key,
      payload: payload,
      detailIDToReload: consumableID,
      boundScope: scope,
      boundSpaceID: spaceID
    )
  }

  @discardableResult
  public func calibrate(
    consumableID: String,
    unopenedStock: Int,
    boundScope: SessionScope,
    boundSpaceID: String
  ) async -> Bool {
    let consumableKey = "calibrate:\(consumableID):\(unopenedStock)"
    let key = stableIdempotencyKey(partition: boundScope.partition, spaceID: boundSpaceID, consumableKey: consumableKey)
    let payload = CalibrateConsumableRequest(
      idempotencyKey: key,
      consumableID: consumableID,
      unopenedStock: unopenedStock
    )
    return await executeCommand(
      consumableKey: consumableKey,
      submittedKey: key,
      payload: payload,
      detailIDToReload: consumableID,
      boundScope: boundScope,
      boundSpaceID: boundSpaceID
    )
  }

  @discardableResult
  public func archive(
    consumableID: String,
    boundScope: SessionScope? = nil,
    boundSpaceID: String? = nil
  ) async -> Bool {
    guard let session = authStore.activeSession, let space = session.activeSpace else { return false }
    let scope = boundScope ?? session.scope
    let spaceID = boundSpaceID ?? space.id
    let consumableKey = "archive:\(consumableID)"
    let key = stableIdempotencyKey(partition: scope.partition, spaceID: spaceID, consumableKey: consumableKey)
    let payload = LifecycleConsumableRequest(action: "archive", idempotencyKey: key, consumableID: consumableID)
    return await executeCommand(
      consumableKey: consumableKey,
      submittedKey: key,
      payload: payload,
      detailIDToReload: consumableID,
      boundScope: scope,
      boundSpaceID: spaceID
    )
  }

  @discardableResult
  public func restore(
    consumableID: String,
    boundScope: SessionScope? = nil,
    boundSpaceID: String? = nil
  ) async -> Bool {
    guard let session = authStore.activeSession, let space = session.activeSpace else { return false }
    let scope = boundScope ?? session.scope
    let spaceID = boundSpaceID ?? space.id
    let consumableKey = "restore:\(consumableID)"
    let key = stableIdempotencyKey(partition: scope.partition, spaceID: spaceID, consumableKey: consumableKey)
    let payload = LifecycleConsumableRequest(action: "restore", idempotencyKey: key, consumableID: consumableID)
    return await executeCommand(
      consumableKey: consumableKey,
      submittedKey: key,
      payload: payload,
      detailIDToReload: consumableID,
      boundScope: scope,
      boundSpaceID: spaceID
    )
  }

  @discardableResult
  public func claimPurchases(
    orderItemIDs: [String],
    consumableID: String?,
    newConsumableName: String?,
    boundScope: SessionScope,
    boundSpaceID: String
  ) async -> Bool {
    let targetTag = consumableID ?? ("new:" + (newConsumableName ?? ""))
    let consumableKey = "claim:\(orderItemIDs.sorted().joined(separator: ",")):\(targetTag)"
    let key = stableIdempotencyKey(partition: boundScope.partition, spaceID: boundSpaceID, consumableKey: consumableKey)
    let payload = ClaimConsumableRequest(
      idempotencyKey: key,
      orderItemIDs: orderItemIDs,
      consumableID: consumableID,
      newConsumableName: newConsumableName
    )
    return await executeCommand(
      consumableKey: consumableKey,
      submittedKey: key,
      payload: payload,
      detailIDToReload: consumableID,
      boundScope: boundScope,
      boundSpaceID: boundSpaceID
    )
  }

  private func executeCommand<Body: Encodable & Sendable>(
    consumableKey: String,
    submittedKey: String,
    payload: Body,
    detailIDToReload: String?,
    boundScope: SessionScope,
    boundSpaceID: String
  ) async -> Bool {
    guard authStore.isCurrentScope(boundScope),
          authStore.activeSession?.activeSpaceID == boundSpaceID
    else {
      return false
    }
    let creds: LedgerAPIClient.RequestCredentials
    do {
      creds = try await authStore.resolveActiveCredentials(forFrozenScope: boundScope)
    } catch {
      return false
    }
    guard !Task.isCancelled,
          authStore.isCurrentScope(boundScope),
          authStore.activeSession?.activeSpaceID == boundSpaceID
    else {
      return false
    }

    isSubmitting = true
    errorMessage = nil
    defer { isSubmitting = false }

    do {
      _ = try await api.executeConsumableCommand(
        spaceID: boundSpaceID,
        payload: payload,
        credentials: creds
      )
      // P1-3: Compare-and-delete — only clear the pending key if it STILL matches `submittedKey`!
      clearIdempotencyKeyIfMatching(
        partition: boundScope.partition,
        spaceID: boundSpaceID,
        consumableKey: consumableKey,
        submittedKey: submittedKey
      )
      guard !Task.isCancelled,
            authStore.isCurrentScope(boundScope),
            authStore.activeSession?.activeSpaceID == boundSpaceID
      else {
        return false
      }
      await refresh()
      if let detailIDToReload, selectedDetail?.consumable.id == detailIDToReload {
        await loadDetail(consumableID: detailIDToReload)
      }
      await onDataMutated?()
      // P0-4: Re-verify after post-mutation refresh awaits so caller never displays a cross-space toast!
      return !Task.isCancelled
        && authStore.isCurrentScope(boundScope)
        && authStore.activeSession?.activeSpaceID == boundSpaceID
    } catch let error as LedgerAPIError {
      guard !Task.isCancelled else { return false }
      if error.isSessionInvalidated {
        await authStore.handlePassiveSessionInvalidation(for: creds, error: error)
        return false
      }
      // On non-retryable 4xx validation/conflict errors (not transient network/5xx), clear ONLY if exact key matches.
      if !error.isTransientNetworkOrServerFailure {
        clearIdempotencyKeyIfMatching(
          partition: boundScope.partition,
          spaceID: boundSpaceID,
          consumableKey: consumableKey,
          submittedKey: submittedKey
        )
      }
      if authStore.isCurrentScope(boundScope),
         authStore.activeSession?.activeSpaceID == boundSpaceID {
        errorMessage = error.localizedDescription
      }
      return false
    } catch is CancellationError {
      return false
    } catch {
      if authStore.isCurrentScope(boundScope),
         authStore.activeSession?.activeSpaceID == boundSpaceID {
        errorMessage = error.localizedDescription
      }
      return false
    }
  }
}
