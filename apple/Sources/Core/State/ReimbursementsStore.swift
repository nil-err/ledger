import Foundation
import Observation

/// Manages Reimbursements list, detail, create/edit/submit/return/cancel/delete,
/// idempotent payout settlement, and cash return with strict `(frozenScope, spaceID)` isolation.
@MainActor
@Observable
public final class ReimbursementsStore {
  public let authStore: AuthSessionStore
  public let api: LedgerAPIClient

  public private(set) var reimbursements: [ReimbursementDTO] = []
  public private(set) var selectedDetail: ReimbursementDTO?
  public var statusFilter: ReimbursementStatus? = nil
  public var excessOnly: Bool = false
  public var searchText: String = ""

  public private(set) var isLoading: Bool = false
  public private(set) var isSubmitting: Bool = false
  public private(set) var errorMessage: String?
  public private(set) var conflictNotice: String?

  public var onDataMutated: (() async -> Void)?

  private var pendingPayoutKeys: [String: String] = [:]
  private var loadGeneration: UInt64 = 0
  private var activeLoadTask: Task<Void, Never>?
  private var cancellationHookID: UUID?
  private var spaceChangedHookID: UUID?

  public init(authStore: AuthSessionStore, api: LedgerAPIClient? = nil) {
    self.authStore = authStore
    self.api = api ?? authStore.api

    self.cancellationHookID = authStore.registerSessionCancellationHook { [weak self] in
      self?.resetInMemoryState()
    }
    self.spaceChangedHookID = authStore.registerActiveSpaceChangedHook { [weak self] _ in
      self?.resetInMemoryState()
    }
  }

  public var filteredReimbursements: [ReimbursementDTO] {
    let query = searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    return reimbursements.filter { item in
      if let statusFilter, item.status != statusFilter {
        return false
      }
      if excessOnly && !item.hasExcessAlert {
        return false
      }
      if !query.isEmpty {
        let haystack = [item.title, item.claimantDisplayName, item.note ?? ""]
          .joined(separator: " ")
          .lowercased()
        if !haystack.contains(query) {
          return false
        }
      }
      return true
    }
  }

  /// Pure `Int64` summary totals across currently loaded non-cancelled reimbursements.
  public var totalUnpaidBaseCents: Int64 {
    reimbursements
      .filter { $0.status == .draft || $0.status == .submitted }
      .reduce(Int64(0)) { $0 + $1.totalUnpaidBaseCents }
  }

  public var totalReimbursedNetBaseCents: Int64 {
    reimbursements
      .filter { $0.status != .cancelled }
      .reduce(Int64(0)) { $0 + $1.netReimbursedBaseCents }
  }

  public var excessAlertCount: Int {
    reimbursements.filter { $0.status != .cancelled && $0.hasExcessAlert }.count
  }

  public func stablePayoutKey(for fingerprint: String) -> String {
    if let existing = pendingPayoutKeys[fingerprint] {
      return existing
    }
    let fresh = "app_payout_\(UUID().uuidString.lowercased())"
    pendingPayoutKeys[fingerprint] = fresh
    return fresh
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
    reimbursements = []
    selectedDetail = nil
    statusFilter = nil
    excessOnly = false
    searchText = ""
    errorMessage = nil
    conflictNotice = nil
    pendingPayoutKeys.removeAll()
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
        let fetched = try await self.api.listReimbursements(
          spaceID: targetSpaceID,
          status: nil,
          claimExcessFlagged: nil,
          limit: 100,
          offset: 0,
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
        self.reimbursements = fetched.reimbursements
        if let currentDetailID = self.selectedDetail?.id,
           let refreshedDetail = fetched.reimbursements.first(where: { $0.id == currentDetailID }) {
          self.selectedDetail = refreshedDetail
        }
        self.errorMessage = nil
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

  public func loadDetail(reimbursementID: String) async {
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

    do {
      let detail = try await api.getReimbursement(
        spaceID: targetSpaceID,
        reimbursementID: reimbursementID,
        credentials: creds
      )
      guard !Task.isCancelled,
            authStore.isCurrentScope(frozenScope),
            authStore.activeSession?.activeSpaceID == targetSpaceID,
            detail.spaceID == targetSpaceID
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

  // MARK: - Writes

  public func create(
    _ payload: CreateReimbursementRequest,
    boundScope: SessionScope,
    boundSpaceID: String
  ) async -> ReimbursementDTO? {
    await executeWrite(reimbursementID: nil, boundScope: boundScope, boundSpaceID: boundSpaceID) { spaceID, creds in
      try await self.api.createReimbursement(spaceID: spaceID, payload: payload, credentials: creds)
    }
  }

  public func update(
    reimbursementID: String,
    payload: UpdateReimbursementRequest,
    boundScope: SessionScope,
    boundSpaceID: String
  ) async -> ReimbursementDTO? {
    await executeWrite(reimbursementID: reimbursementID, boundScope: boundScope, boundSpaceID: boundSpaceID) { spaceID, creds in
      try await self.api.updateReimbursement(
        spaceID: spaceID,
        reimbursementID: reimbursementID,
        payload: payload,
        credentials: creds
      )
    }
  }

  @discardableResult
  public func submit(
    reimbursementID: String,
    expectedVersion: Int,
    boundScope: SessionScope,
    boundSpaceID: String
  ) async -> ReimbursementDTO? {
    await executeWrite(reimbursementID: reimbursementID, boundScope: boundScope, boundSpaceID: boundSpaceID) { spaceID, creds in
      try await self.api.submitReimbursement(
        spaceID: spaceID,
        reimbursementID: reimbursementID,
        expectedVersion: expectedVersion,
        credentials: creds
      )
    }
  }

  @discardableResult
  public func returnToDraft(
    reimbursementID: String,
    expectedVersion: Int,
    boundScope: SessionScope,
    boundSpaceID: String
  ) async -> ReimbursementDTO? {
    await executeWrite(reimbursementID: reimbursementID, boundScope: boundScope, boundSpaceID: boundSpaceID) { spaceID, creds in
      try await self.api.returnReimbursementToDraft(
        spaceID: spaceID,
        reimbursementID: reimbursementID,
        expectedVersion: expectedVersion,
        credentials: creds
      )
    }
  }

  @discardableResult
  public func cancel(
    reimbursementID: String,
    expectedVersion: Int,
    boundScope: SessionScope,
    boundSpaceID: String
  ) async -> ReimbursementDTO? {
    await executeWrite(reimbursementID: reimbursementID, boundScope: boundScope, boundSpaceID: boundSpaceID) { spaceID, creds in
      try await self.api.cancelReimbursement(
        spaceID: spaceID,
        reimbursementID: reimbursementID,
        expectedVersion: expectedVersion,
        credentials: creds
      )
    }
  }

  @discardableResult
  public func deleteDraft(
    reimbursementID: String,
    expectedVersion: Int,
    boundScope: SessionScope,
    boundSpaceID: String
  ) async -> Bool {
    let result = await executeWrite(reimbursementID: reimbursementID, boundScope: boundScope, boundSpaceID: boundSpaceID) { spaceID, creds in
      try await self.api.deleteReimbursement(
        spaceID: spaceID,
        reimbursementID: reimbursementID,
        expectedVersion: expectedVersion,
        credentials: creds
      )
      return Optional<ReimbursementDTO>.none
    }
    if errorMessage == nil && conflictNotice == nil {
      if selectedDetail?.id == reimbursementID {
        selectedDetail = nil
      }
      return true
    }
    return result != nil
  }

  @discardableResult
  public func recordPayout(
    reimbursementID: String,
    orderItemID: String?,
    payoutBaseCents: Int64?,
    reimbursedAccountID: String?,
    paidOn: String?,
    note: String?,
    expectedVersion: Int,
    boundScope: SessionScope,
    boundSpaceID: String
  ) async -> Bool {
    let fingerprint = "payout:\(boundSpaceID):\(reimbursementID):\(orderItemID ?? "all"):\(payoutBaseCents ?? -1):\(paidOn ?? "")"
    let key = stablePayoutKey(for: fingerprint)
    let payload = RecordReimbursementPayoutRequest(
      idempotencyKey: key,
      orderItemID: orderItemID,
      payoutBaseCents: payoutBaseCents,
      reimbursedAccountID: reimbursedAccountID,
      paidOn: paidOn,
      note: note,
      expectedVersion: expectedVersion
    )
    let ok = await executeVoidWrite(
      reimbursementID: reimbursementID,
      payoutFingerprint: fingerprint,
      boundScope: boundScope,
      boundSpaceID: boundSpaceID
    ) { spaceID, creds in
      try await self.api.recordReimbursementPayout(
        spaceID: spaceID,
        reimbursementID: reimbursementID,
        payload: payload,
        credentials: creds
      )
    }
    return ok
  }

  @discardableResult
  public func recordCashReturn(
    reimbursementID: String,
    payload: RecordReimbursementCashReturnRequest,
    boundScope: SessionScope,
    boundSpaceID: String
  ) async -> Bool {
    await executeVoidWrite(
      reimbursementID: reimbursementID,
      payoutFingerprint: nil,
      boundScope: boundScope,
      boundSpaceID: boundSpaceID
    ) { spaceID, creds in
      try await self.api.recordReimbursementCashReturn(
        spaceID: spaceID,
        reimbursementID: reimbursementID,
        payload: payload,
        credentials: creds
      )
    }
  }

  // MARK: - Guarded Write Helpers

  private func executeWrite(
    reimbursementID: String?,
    boundScope: SessionScope,
    boundSpaceID: String,
    operation: @escaping @Sendable (String, LedgerAPIClient.RequestCredentials) async throws -> ReimbursementDTO?
  ) async -> ReimbursementDTO? {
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
    conflictNotice = nil
    defer { isSubmitting = false }

    do {
      let updated = try await operation(boundSpaceID, creds)
      guard !Task.isCancelled,
            authStore.isCurrentScope(boundScope),
            authStore.activeSession?.activeSpaceID == boundSpaceID
      else {
        return nil
      }
      if let updated {
        selectedDetail = updated
      }
      await refresh()
      await onDataMutated?()
      return updated
    } catch let error as LedgerAPIError {
      guard !Task.isCancelled else { return nil }
      if error.isSessionInvalidated {
        await authStore.handlePassiveSessionInvalidation(for: creds, error: error)
        return nil
      }
      guard authStore.isCurrentScope(boundScope),
            authStore.activeSession?.activeSpaceID == boundSpaceID
      else {
        return nil
      }
      if error.isReimbursementOptimisticConflict {
        conflictNotice = error.localizedDescription
        await refresh()
        if let reimbursementID {
          await loadDetail(reimbursementID: reimbursementID)
        }
      } else {
        errorMessage = error.localizedDescription
      }
      return nil
    } catch {
      if authStore.isCurrentScope(boundScope),
         authStore.activeSession?.activeSpaceID == boundSpaceID {
        errorMessage = error.localizedDescription
      }
      return nil
    }
  }

  private func executeVoidWrite(
    reimbursementID: String,
    payoutFingerprint: String?,
    boundScope: SessionScope,
    boundSpaceID: String,
    operation: @escaping @Sendable (String, LedgerAPIClient.RequestCredentials) async throws -> Void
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
    conflictNotice = nil
    defer { isSubmitting = false }

    do {
      try await operation(boundSpaceID, creds)
      if let payoutFingerprint {
        pendingPayoutKeys.removeValue(forKey: payoutFingerprint)
      }
      guard !Task.isCancelled,
            authStore.isCurrentScope(boundScope),
            authStore.activeSession?.activeSpaceID == boundSpaceID
      else {
        return false
      }
      await loadDetail(reimbursementID: reimbursementID)
      await refresh()
      await onDataMutated?()
      return true
    } catch let error as LedgerAPIError {
      guard !Task.isCancelled else { return false }
      if error.isSessionInvalidated {
        await authStore.handlePassiveSessionInvalidation(for: creds, error: error)
        return false
      }
      if let payoutFingerprint, !error.isTransientNetworkOrServerFailure {
        pendingPayoutKeys.removeValue(forKey: payoutFingerprint)
      }
      guard authStore.isCurrentScope(boundScope),
            authStore.activeSession?.activeSpaceID == boundSpaceID
      else {
        return false
      }
      if error.isReimbursementOptimisticConflict {
        conflictNotice = error.localizedDescription
        await loadDetail(reimbursementID: reimbursementID)
        await refresh()
      } else {
        errorMessage = error.localizedDescription
      }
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
