import Foundation
import Observation

/// Manages the Review Queue (`GET /review-queue?sources=1`, batch funding `/confirm`,
/// item/refund/income/conflict resolution `/resolve`) with strict Red-Team C1/C2 isolation
/// and automatic refresh + difference surfacing on HTTP `409` optimistic-lock conflicts.
@MainActor
@Observable
public final class ReviewQueueStore {
  public let authStore: AuthSessionStore
  public let api: LedgerAPIClient

  public private(set) var queue: ReviewQueueResponse?
  public var selectedFilter: ReviewQueueFilterKind = .all
  public var selectedPaymentIDs: Set<String> = []
  public private(set) var isLoading: Bool = false
  public private(set) var isSubmitting: Bool = false
  public private(set) var errorMessage: String?
  public private(set) var conflictNotice: String?

  public var onQueueUpdated: ((ReviewQueueCountDTO) async -> Void)?
  public var onDataMutated: (() async -> Void)?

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

  public var totalCount: Int {
    queue?.totalCount ?? 0
  }

  public var payments: [ReviewQueuePaymentDTO] { queue?.payments ?? [] }
  public var orderItems: [ReviewQueueOrderItemDTO] { queue?.orderItems ?? [] }
  public var refunds: [ReviewQueueRefundDTO] { queue?.refunds ?? [] }
  public var incomes: [ReviewQueueIncomeDTO] { queue?.incomes ?? [] }
  public var sourceConflicts: [ReviewQueueSourceConflictDTO] { queue?.sourceConflicts ?? [] }
  public var reimbursements: [ReviewQueueReimbursementDTO] { queue?.reimbursements ?? [] }

  public func count(for filter: ReviewQueueFilterKind) -> Int {
    switch filter {
    case .all: return totalCount
    case .payments: return payments.count
    case .orderItems: return orderItems.count
    case .refunds: return refunds.count
    case .incomes: return incomes.count
    case .sourceConflicts: return sourceConflicts.count
    case .reimbursements: return reimbursements.count
    }
  }

  /// Eligible payments selected for batch funding (strictly capped at 5 per server rule).
  public var selectedBatchPayments: [ReviewQueuePaymentDTO] {
    payments.filter { selectedPaymentIDs.contains($0.paymentID) && $0.isMissingFundingOnly }
  }

  public func togglePaymentSelection(_ payment: ReviewQueuePaymentDTO) {
    guard payment.isMissingFundingOnly else { return }
    if selectedPaymentIDs.contains(payment.paymentID) {
      selectedPaymentIDs.remove(payment.paymentID)
      return
    }
    guard selectedPaymentIDs.count < 5 else {
      errorMessage = "单次批量补齐资金账户最多勾选 5 笔付款。"
      return
    }
    if let firstSelected = selectedBatchPayments.first, firstSelected.currency != payment.currency {
      errorMessage = "批量补齐仅支持相同币种（当前已选 \(firstSelected.currency)）。"
      return
    }
    errorMessage = nil
    selectedPaymentIDs.insert(payment.paymentID)
  }

  public func clearSelection() {
    selectedPaymentIDs.removeAll()
  }

  public func dismissConflictNotice() {
    conflictNotice = nil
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
    queue = nil
    selectedFilter = .all
    selectedPaymentIDs.removeAll()
    errorMessage = nil
    conflictNotice = nil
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
        let fetched = try await self.api.fetchReviewQueue(
          spaceID: targetSpaceID,
          type: nil,
          includeSources: true,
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
        self.queue = fetched
        // Prune selections that no longer exist or are no longer batch-eligible.
        let eligibleIDs = Set(fetched.payments.filter(\.isMissingFundingOnly).map(\.paymentID))
        self.selectedPaymentIDs = self.selectedPaymentIDs.intersection(eligibleIDs)
        self.errorMessage = nil

        let countDTO = ReviewQueueCountDTO(
          spaceID: fetched.spaceID,
          totalCount: fetched.totalCount,
          counts: fetched.counts.toCountBreakdown()
        )
        await self.onQueueUpdated?(countDTO)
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

  // MARK: - Mutations with 409 Optimistic-Lock Conflict Self-Healing

  @discardableResult
  public func batchFundPayments(
    rows: [PaymentRowVersionRef],
    accountID: String,
    remember: Bool,
    boundScope: SessionScope? = nil,
    boundSpaceID: String? = nil
  ) async -> Bool {
    guard !rows.isEmpty, rows.count <= 5 else {
      errorMessage = "请选择 1 至 5 笔同币种待补账户付款。"
      return false
    }
    let body = BatchFundPaymentsRequest(rows: rows, accountID: accountID, remember: remember)
    return await executeMutation(boundScope: boundScope, boundSpaceID: boundSpaceID) { spaceID, creds in
      try await self.api.confirmReviewAction(spaceID: spaceID, body: body, credentials: creds)
    }
  }

  @discardableResult
  public func completePaymentFunding(
    paymentID: String,
    expectedVersion: Int,
    fundingAccountID: String,
    reconcileNote: String? = nil,
    boundScope: SessionScope? = nil,
    boundSpaceID: String? = nil
  ) async -> Bool {
    let body = CompletePaymentFundingRequest(
      paymentID: paymentID,
      expectedPaymentVersion: expectedVersion,
      fundingAccountID: fundingAccountID,
      reconcileNote: reconcileNote
    )
    return await executeMutation(boundScope: boundScope, boundSpaceID: boundSpaceID) { spaceID, creds in
      try await self.api.resolveReviewAction(spaceID: spaceID, body: body, credentials: creds)
    }
  }

  @discardableResult
  public func confirmPaymentReconciled(
    paymentID: String,
    expectedVersion: Int,
    reason: String,
    boundScope: SessionScope? = nil,
    boundSpaceID: String? = nil
  ) async -> Bool {
    let trimmed = reason.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else {
      errorMessage = "请填写人工核平说明。"
      return false
    }
    let body = ConfirmPaymentReconciledRequest(
      paymentID: paymentID,
      reason: trimmed,
      expectedPaymentVersion: expectedVersion
    )
    return await executeMutation(boundScope: boundScope, boundSpaceID: boundSpaceID) { spaceID, creds in
      try await self.api.resolveReviewAction(spaceID: spaceID, body: body, credentials: creds)
    }
  }

  @discardableResult
  public func resolveOrderItem(
    _ request: ResolveOrderItemRequest,
    boundScope: SessionScope? = nil,
    boundSpaceID: String? = nil
  ) async -> Bool {
    await executeMutation(boundScope: boundScope, boundSpaceID: boundSpaceID) { spaceID, creds in
      try await self.api.resolveReviewAction(
        spaceID: spaceID,
        body: request,
        idempotencyKey: request.idempotencyKey,
        credentials: creds
      )
    }
  }

  @discardableResult
  public func adjustFrozenAllocation(
    _ request: AdjustFrozenAllocationRequest,
    boundScope: SessionScope? = nil,
    boundSpaceID: String? = nil
  ) async -> Bool {
    await executeMutation(boundScope: boundScope, boundSpaceID: boundSpaceID) { spaceID, creds in
      try await self.api.resolveReviewAction(spaceID: spaceID, body: request, credentials: creds)
    }
  }

  @discardableResult
  public func linkOrphanRefund(
    refundID: String,
    expectedVersion: Int,
    orderItemID: String,
    boundScope: SessionScope? = nil,
    boundSpaceID: String? = nil
  ) async -> Bool {
    guard let session = authStore.activeSession, let space = session.activeSpace else { return false }
    let frozenScope = boundScope ?? session.scope
    let targetSpaceID = boundSpaceID ?? space.id
    guard authStore.isCurrentScope(frozenScope), session.activeSpaceID == targetSpaceID else {
      return false
    }

    let idempotencyKey = "app_refund_link_\(refundID)_\(orderItemID)_\(expectedVersion)"
    return await executeMutation(boundScope: frozenScope, boundSpaceID: targetSpaceID) { spaceID, creds in
      let target = try await self.api.fetchRefundTarget(
        spaceID: spaceID,
        orderItemID: orderItemID,
        credentials: creds
      )
      let req = ConfirmRefundReviewRequest(
        action: "link_orphan_refund",
        refundID: refundID,
        expectedVersion: expectedVersion,
        orderItemID: orderItemID,
        expectedPaymentVersion: target.paymentVersion,
        idempotencyKey: idempotencyKey
      )
      try await self.api.confirmReviewAction(
        spaceID: spaceID,
        body: req,
        idempotencyKey: idempotencyKey,
        credentials: creds
      )
    }
  }

  @discardableResult
  public func rejectRefundCandidate(
    refundID: String,
    expectedVersion: Int,
    boundScope: SessionScope? = nil,
    boundSpaceID: String? = nil
  ) async -> Bool {
    let req = ConfirmRefundReviewRequest(
      action: "reject_refund_candidate",
      refundID: refundID,
      expectedVersion: expectedVersion
    )
    return await executeMutation(boundScope: boundScope, boundSpaceID: boundSpaceID) { spaceID, creds in
      try await self.api.confirmReviewAction(spaceID: spaceID, body: req, credentials: creds)
    }
  }

  @discardableResult
  public func confirmOrphanRefund(
    refundID: String,
    expectedVersion: Int,
    boundScope: SessionScope? = nil,
    boundSpaceID: String? = nil
  ) async -> Bool {
    let req = ConfirmRefundReviewRequest(
      action: "confirm_orphan_refund",
      refundID: refundID,
      expectedVersion: expectedVersion
    )
    return await executeMutation(boundScope: boundScope, boundSpaceID: boundSpaceID) { spaceID, creds in
      try await self.api.confirmReviewAction(spaceID: spaceID, body: req, credentials: creds)
    }
  }

  @discardableResult
  public func completeIncomeAccount(
    incomeID: String,
    destinationAccountID: String,
    expectedVersion: Int,
    boundScope: SessionScope? = nil,
    boundSpaceID: String? = nil
  ) async -> Bool {
    let req = CompleteIncomeAccountRequest(
      incomeID: incomeID,
      destinationAccountID: destinationAccountID,
      expectedVersion: expectedVersion
    )
    return await executeMutation(boundScope: boundScope, boundSpaceID: boundSpaceID) { spaceID, creds in
      try await self.api.resolveReviewAction(spaceID: spaceID, body: req, credentials: creds)
    }
  }

  @discardableResult
  public func resolveSourceConflict(
    sourceRecordID: String,
    resolution: String,
    expectedVersion: Int,
    expectedPaymentVersion: Int? = nil,
    reason: String? = nil,
    boundScope: SessionScope? = nil,
    boundSpaceID: String? = nil
  ) async -> Bool {
    let req = ResolveSourceConflictRequest(
      sourceRecordID: sourceRecordID,
      resolution: resolution,
      expectedVersion: expectedVersion,
      expectedPaymentVersion: expectedPaymentVersion,
      reason: reason
    )
    return await executeMutation(boundScope: boundScope, boundSpaceID: boundSpaceID) { spaceID, creds in
      try await self.api.resolveReviewAction(spaceID: spaceID, body: req, credentials: creds)
    }
  }

  // MARK: - Shared Guarded Mutation Pipeline

  private func executeMutation(
    boundScope: SessionScope?,
    boundSpaceID: String?,
    operation: @escaping @Sendable (String, LedgerAPIClient.RequestCredentials) async throws -> Void
  ) async -> Bool {
    guard let session = authStore.activeSession, let space = session.activeSpace else {
      return false
    }
    let frozenScope = boundScope ?? session.scope
    let targetSpaceID = boundSpaceID ?? space.id
    guard authStore.isCurrentScope(frozenScope),
          authStore.activeSession?.activeSpaceID == targetSpaceID
    else {
      return false
    }

    let creds: LedgerAPIClient.RequestCredentials
    do {
      creds = try await authStore.resolveActiveCredentials(forFrozenScope: frozenScope)
    } catch {
      return false
    }

    guard !Task.isCancelled,
          authStore.isCurrentScope(frozenScope),
          authStore.activeSession?.activeSpaceID == targetSpaceID
    else {
      return false
    }

    isSubmitting = true
    errorMessage = nil
    conflictNotice = nil
    defer { isSubmitting = false }

    do {
      try await operation(targetSpaceID, creds)
      guard !Task.isCancelled,
            authStore.isCurrentScope(frozenScope),
            authStore.activeSession?.activeSpaceID == targetSpaceID
      else {
        return false
      }
      selectedPaymentIDs.removeAll()
      await refresh()
      await onDataMutated?()
      return true
    } catch let error as LedgerAPIError {
      guard !Task.isCancelled else { return false }
      if error.isSessionInvalidated {
        await authStore.handlePassiveSessionInvalidation(for: creds, error: error)
        return false
      }
      guard authStore.isCurrentScope(frozenScope),
            authStore.activeSession?.activeSpaceID == targetSpaceID
      else {
        return false
      }
      // Graceful 409 optimistic lock handling: refresh server truth and surface difference notice!
      if error.isReviewOptimisticConflict || error.isConflict {
        conflictNotice = error.localizedDescription
        selectedPaymentIDs.removeAll()
        await refresh()
      } else {
        errorMessage = error.localizedDescription
      }
      return false
    } catch is CancellationError {
      return false
    } catch {
      guard !Task.isCancelled,
            authStore.isCurrentScope(frozenScope),
            authStore.activeSession?.activeSpaceID == targetSpaceID
      else {
        return false
      }
      errorMessage = error.localizedDescription
      return false
    }
  }
}
