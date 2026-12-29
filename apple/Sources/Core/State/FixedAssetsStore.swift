import Foundation
import Observation

/// Manages Fixed Assets list, SWR snapshot cache (`fixed_assets.json`), create/update/dispose writes,
/// and strict `(frozenScope, spaceID)` isolation.
@MainActor
@Observable
public final class FixedAssetsStore {
  public let authStore: AuthSessionStore
  public let api: LedgerAPIClient
  public let snapshotStore: SnapshotStore
  public let clock: @Sendable () -> Date

  public private(set) var assets: [FixedAssetDTO] = []
  public private(set) var summary: FixedAssetSummaryDTO = .init()
  public private(set) var serverToday: String = ""
  public var statusFilter: FixedAssetStatus? = nil
  public var sortOption: FixedAssetSortOption = .dailyCostDesc
  public var searchText: String = ""

  public private(set) var isLoading: Bool = false
  public private(set) var isSubmitting: Bool = false
  public private(set) var errorMessage: String?

  public var onDataMutated: (() async -> Void)?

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

    self.cancellationHookID = authStore.registerSessionCancellationHook { [weak self] in
      self?.resetInMemoryState()
    }
    self.spaceChangedHookID = authStore.registerActiveSpaceChangedHook { [weak self] _ in
      self?.resetInMemoryState()
    }
  }

  public var filteredAssets: [FixedAssetDTO] {
    let query = searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let filtered = assets.filter { asset in
      if let statusFilter, asset.status != statusFilter {
        return false
      }
      if !query.isEmpty {
        let haystack = [asset.name, asset.category ?? "", asset.merchantName ?? "", asset.notes ?? ""]
          .joined(separator: " ")
          .lowercased()
        if !haystack.contains(query) {
          return false
        }
      }
      return true
    }

    switch sortOption {
    case .dailyCostDesc:
      return filtered.sorted { a, b in
        let lhs = a.dailyCostCents ?? Int64.min
        let rhs = b.dailyCostCents ?? Int64.min
        if lhs != rhs { return lhs > rhs }
        return a.purchasedOn > b.purchasedOn
      }
    case .purchasedDesc:
      return filtered.sorted { a, b in
        if a.purchasedOn != b.purchasedOn { return a.purchasedOn > b.purchasedOn }
        return a.name < b.name
      }
    case .warrantySoon:
      return filtered.sorted { a, b in
        let lhs = a.warrantyDaysRemainingInt ?? Int.max
        let rhs = b.warrantyDaysRemainingInt ?? Int.max
        if lhs != rhs { return lhs < rhs }
        return a.name < b.name
      }
    }
  }

  public func cancelAllTasks() {
    loadGeneration &+= 1
    activeLoadTask?.cancel()
    activeLoadTask = nil
    isLoading = false
    isSubmitting = false
  }

  public func resetInMemoryState() {
    cancelAllTasks()
    assets = []
    summary = .init()
    serverToday = ""
    statusFilter = nil
    sortOption = .dailyCostDesc
    searchText = ""
    errorMessage = nil
  }

  public func loadForActiveSpace(forceRefresh: Bool = true) async {
    guard let session = authStore.activeSession, let space = session.activeSpace else {
      resetInMemoryState()
      return
    }
    let scope = session.scope
    let spaceID = space.id

    if let cached = await snapshotStore.load(
      FixedAssetListResponse.self,
      name: "fixed_assets",
      spaceID: spaceID,
      scope: scope
    ) {
      if authStore.isCurrentScope(scope),
         authStore.activeSession?.activeSpaceID == spaceID,
         cached.payload.spaceID == spaceID {
        assets = cached.payload.assets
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
        let fetched = try await self.api.listFixedAssets(
          spaceID: targetSpaceID,
          status: nil,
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
        self.assets = fetched.assets
        self.summary = fetched.summary
        self.serverToday = fetched.today
        self.errorMessage = nil
        _ = await self.snapshotStore.save(
          fetched,
          name: "fixed_assets",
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

  public func createAsset(
    _ payload: CreateFixedAssetRequest,
    boundScope: SessionScope,
    boundSpaceID: String
  ) async -> FixedAssetDTO? {
    await executeWrite(boundScope: boundScope, boundSpaceID: boundSpaceID) { spaceID, creds in
      try await self.api.createFixedAsset(spaceID: spaceID, payload: payload, credentials: creds)
    }
  }

  public func updateAsset(
    _ payload: UpdateFixedAssetRequest,
    boundScope: SessionScope,
    boundSpaceID: String
  ) async -> FixedAssetDTO? {
    await executeWrite(boundScope: boundScope, boundSpaceID: boundSpaceID) { spaceID, creds in
      try await self.api.updateFixedAsset(spaceID: spaceID, payload: payload, credentials: creds)
    }
  }

  public func disposeAsset(
    _ payload: DisposeFixedAssetRequest,
    boundScope: SessionScope,
    boundSpaceID: String
  ) async -> FixedAssetDTO? {
    await executeWrite(boundScope: boundScope, boundSpaceID: boundSpaceID) { spaceID, creds in
      try await self.api.disposeFixedAsset(spaceID: spaceID, payload: payload, credentials: creds)
    }
  }

  private func executeWrite(
    boundScope: SessionScope,
    boundSpaceID: String,
    operation: @escaping @Sendable (String, LedgerAPIClient.RequestCredentials) async throws -> FixedAssetDTO
  ) async -> FixedAssetDTO? {
    guard authStore.isCurrentScope(boundScope),
          authStore.activeSession?.activeSpaceID == boundSpaceID
    else {
      return nil
    }
    let creds: LedgerAPIClient.RequestCredentials
    do {
      creds = try await authStore.resolveActiveCredentials(forFrozenScope: boundScope)
    } catch {
      return nil
    }
    guard !Task.isCancelled,
          authStore.isCurrentScope(boundScope),
          authStore.activeSession?.activeSpaceID == boundSpaceID
    else {
      return nil
    }

    isSubmitting = true
    errorMessage = nil
    defer { isSubmitting = false }

    do {
      let updated = try await operation(boundSpaceID, creds)
      guard !Task.isCancelled,
            authStore.isCurrentScope(boundScope),
            authStore.activeSession?.activeSpaceID == boundSpaceID
      else {
        return nil
      }
      await refresh()
      await onDataMutated?()
      return updated
    } catch let error as LedgerAPIError {
      guard !Task.isCancelled else { return nil }
      if error.isSessionInvalidated {
        await authStore.handlePassiveSessionInvalidation(for: creds, error: error)
      } else if authStore.isCurrentScope(boundScope),
                authStore.activeSession?.activeSpaceID == boundSpaceID {
        errorMessage = error.localizedDescription
      }
      return nil
    } catch is CancellationError {
      return nil
    } catch {
      if authStore.isCurrentScope(boundScope),
         authStore.activeSession?.activeSpaceID == boundSpaceID {
        errorMessage = error.localizedDescription
      }
      return nil
    }
  }
}
