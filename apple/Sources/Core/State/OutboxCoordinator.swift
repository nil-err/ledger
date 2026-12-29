import Foundation
import Observation

public enum QuickRecordSubmitOutcome: Equatable, Sendable {
  case confirmed(resourceID: String, replayed: Bool)
  case savedOffline(draft: OutboxDraft)
  case recordConfirmedAttachmentsPartial(draft: OutboxDraft, failedCount: Int)
  /// R2 P1-5: Stage 1 ALREADY committed on the server (carrying `confirmedRecord` & original `idempotencyKey`),
  /// but local Outbox persistence failed. UI MUST freeze the form & key and allow ONLY local persistence /
  /// Stage 2 attachment retry or dismiss+refresh — NEVER re-POST Stage 1!
  case committedLocallyUnpersisted(draft: OutboxDraft, replayed: Bool, message: String)
  case stoppedUnknownAfter7d(draft: OutboxDraft)
  case needsAttention(draft: OutboxDraft, message: String)
  case storageError(message: String)
  case sessionInvalidated
}

/// Orchestrates 2-phase idempotent quick record commits (Stage 1: record -> Stage 2: receipts)
/// and the persistent per-(originHash, userId) Offline Outbox queue.
///
/// Hardened invariants (item:893 + C1 + P1-1 + P1-3 + P1-4):
/// - Drafts are strictly partitioned by `(originHash, userId)` in `Application Support`.
/// - Active submission tasks are tracked & cancelled on logout/401/session-switch (P1-3).
/// - Every disk write passes `expectedEpoch` so a late network response can NEVER resurrect an actively destroyed partition (P1-3).
/// - Corrupt/unreadable/newer-schema `outbox.json` surfaces `storageErrorMessage` and hard-blocks overwrite (P1-4).
/// - Freezes `SessionScope` before awaiting any token rotation and passes `tokenVersion`-aware credentials on 401 (P1-1).
@MainActor
@Observable
public final class OutboxCoordinator {
  public let authStore: AuthSessionStore
  public let outboxStore: OfflineOutboxStore
  public let api: LedgerAPIClient
  public let clock: @Sendable () -> Date

  public private(set) var drafts: [OutboxDraft] = []
  public private(set) var submittingDraftID: UUID?
  public private(set) var activePartition: SubjectPartition?
  public private(set) var storageErrorMessage: String?
  public var onRecordConfirmed: (() async -> Void)?

  private struct UnpersistedCommitKey: Hashable {
    let partition: SubjectPartition
    let draftID: UUID
  }

  private struct UnpersistedCommitEntry {
    var draft: OutboxDraft
    let partitionEpoch: UInt64
  }

  private var activeSubmissionTasks: [UUID: Task<QuickRecordSubmitOutcome, Never>] = [:]
  private var cancellationHookID: UUID?
  /// Final polish #4: Partition-scoped in-memory cache of Stage 1 server-confirmed drafts whose local
  /// Outbox write failed. Ensures BOTH `retryLocalPersistenceAndAttachments` AND normal `submitDraft`
  /// bypass Stage 1 POST and only retry local persistence + Stage 2 attachments until persisted.
  private var unpersistedConfirmedDrafts: [UnpersistedCommitKey: UnpersistedCommitEntry] = [:]

  public init(
    authStore: AuthSessionStore,
    outboxStore: OfflineOutboxStore? = nil,
    api: LedgerAPIClient? = nil,
    clock: (@Sendable () -> Date)? = nil
  ) {
    self.authStore = authStore
    self.outboxStore = outboxStore ?? authStore.outboxStore
    self.api = api ?? authStore.api
    self.clock = clock ?? authStore.clock

    self.cancellationHookID = authStore.registerSessionCancellationHook { [weak self] in
      self?.cancelAllSubmissions()
    }
  }

  public var unfinishedDrafts: [OutboxDraft] {
    drafts.filter(\.isUnfinished)
  }

  public var unfinishedCount: Int {
    unfinishedDrafts.count
  }

  public var hasStoppedAttentionDrafts: Bool {
    unfinishedDrafts.contains { $0.status == .unknownAfter7d || $0.status == .needsAttention }
      || storageErrorMessage != nil
      || !unpersistedCommittedDraftsForCurrentPartition.isEmpty
  }

  /// Final polish #4: Partition-isolated view of server-confirmed drafts awaiting local persistence recovery.
  public var unpersistedCommittedDraftsForCurrentPartition: [OutboxDraft] {
    guard let partition = activePartition ?? authStore.activeSession?.partition else { return [] }
    return unpersistedConfirmedDrafts
      .values
      .filter { $0.draft.origin == partition.origin && $0.draft.userID == partition.userID }
      .map(\.draft)
      .sorted { $0.updatedAt > $1.updatedAt }
  }

  public func hasUnpersistedServerCommit(for draftID: UUID) -> Bool {
    guard let partition = activePartition ?? authStore.activeSession?.partition else { return false }
    return unpersistedConfirmedDrafts[UnpersistedCommitKey(partition: partition, draftID: draftID)] != nil
  }

  /// P1-3: Cancels every in-flight Outbox submission / receipt upload immediately on logout, switch, or 401.
  public func cancelAllSubmissions() {
    for task in activeSubmissionTasks.values {
      task.cancel()
    }
    activeSubmissionTasks.removeAll()
    submittingDraftID = nil
  }

  /// Synchronizes visible in-memory drafts strictly with the authenticated `(originHash, userId)` partition.
  /// When signed out, cancels active submissions and clears memory ONLY (never deletes disk drafts!).
  public func syncWithActiveSession() async {
    cancelAllSubmissions()
    guard let partition = authStore.activeSession?.partition else {
      activePartition = nil
      drafts = []
      storageErrorMessage = nil
      return
    }
    activePartition = partition
    await loadPartitionIntoMemory(partition)
  }

  public func reloadCurrentPartition() async {
    guard let partition = authStore.activeSession?.partition else {
      activePartition = nil
      drafts = []
      storageErrorMessage = nil
      return
    }
    activePartition = partition
    await loadPartitionIntoMemory(partition)
  }

  private func loadPartitionIntoMemory(_ partition: SubjectPartition) async {
    do {
      drafts = try await outboxStore.loadDraftsThrowing(for: partition, now: clock())
      storageErrorMessage = nil
    } catch let error as OutboxStoreError {
      drafts = []
      storageErrorMessage = error.localizedDescription
    } catch {
      drafts = []
      storageErrorMessage = error.localizedDescription
    }
  }

  // MARK: - New Quick Record Submission (Stage 1 + Stage 2 + Offline Outbox Fallback)

  public func submitNewRecord(
    space: SpaceDTO,
    payload: OutboxRecordPayload,
    attachments: [PendingUploadAttachment] = [],
    idempotencyKey: String? = nil
  ) async throws -> QuickRecordSubmitOutcome {
    guard let session = authStore.activeSession,
          session.activeSpace?.id == space.id
    else {
      return .sessionInvalidated
    }

    let frozenScope = session.scope
    let partition = session.partition
    let partitionEpoch = await outboxStore.currentEpoch(for: partition)
    let now = clock()
    let key = idempotencyKey ?? Self.extractIdempotencyKey(from: payload)

    let staged: [StagedOutboxAttachment]
    do {
      staged = try await outboxStore.stageAttachments(attachments, for: partition, expectedEpoch: partitionEpoch)
    } catch let error as OutboxStoreError {
      storageErrorMessage = error.localizedDescription
      throw error
    }

    guard authStore.isCurrentScope(frozenScope),
          authStore.activeSession?.activeSpace?.id == space.id
    else {
      return .sessionInvalidated
    }

    let draft = OutboxDraft(
      origin: session.origin,
      userID: session.user.id,
      spaceID: space.id,
      spaceName: space.name,
      spaceTimezone: space.timezone,
      baseCurrency: space.baseCurrency,
      idempotencyKey: key,
      createdAt: now,
      updatedAt: now,
      payload: payload,
      stagedAttachments: staged,
      confirmedRecord: nil,
      status: .pending
    )

    do {
      try await outboxStore.upsertDraft(draft, for: partition, expectedEpoch: partitionEpoch)
    } catch let error as OutboxStoreError {
      storageErrorMessage = error.localizedDescription
      throw error
    }

    await reloadCurrentPartition()
    return await submitDraft(id: draft.id)
  }

  /// Explicitly triggered by user tap to retry a specific Outbox draft using its ORIGINAL `idempotency_key`.
  /// Tracked in `activeSubmissionTasks` and guarded by `frozenScope` + `partitionEpoch` (P1-1 + P1-3).
  /// Final polish #4: If `(partition, draftID)` already has an in-memory server-confirmed commit awaiting
  /// local persistence, automatically routes to `retryLocalPersistenceAndAttachments` (ZERO duplicate Stage 1 POST).
  public func submitDraft(id: UUID) async -> QuickRecordSubmitOutcome {
    guard let session = authStore.activeSession else {
      return .sessionInvalidated
    }
    let frozenScope = session.scope
    let partition = session.partition
    let partitionEpoch = await outboxStore.currentEpoch(for: partition)

    let cacheKey = UnpersistedCommitKey(partition: partition, draftID: id)
    if let cached = unpersistedConfirmedDrafts[cacheKey] {
      if cached.partitionEpoch == partitionEpoch {
        return await retryLocalPersistenceAndAttachments(for: cached.draft)
      }
      // Partition was actively destroyed -> drop stale in-memory cache entry!
      unpersistedConfirmedDrafts.removeValue(forKey: cacheKey)
    }

    let taskID = UUID()
    let task = Task<QuickRecordSubmitOutcome, Never> { @MainActor [weak self] in
      guard let self else { return .sessionInvalidated }
      defer {
        self.activeSubmissionTasks.removeValue(forKey: taskID)
        if self.submittingDraftID == id {
          self.submittingDraftID = nil
        }
      }
      return await self.runTrackedSubmission(
        id: id,
        frozenScope: frozenScope,
        partition: partition,
        partitionEpoch: partitionEpoch
      )
    }
    activeSubmissionTasks[taskID] = task
    return await task.value
  }

  /// R2 P1-5: Retries ONLY local Outbox persistence and pending Stage 2 receipt uploads for a draft whose
  /// Stage 1 record was ALREADY committed on the server (`confirmedRecord != nil`).
  /// Structurally NEVER invokes Stage 1 (`executeStageOne`) so duplicate record creation is impossible!
  public func retryLocalPersistenceAndAttachments(
    for committedDraft: OutboxDraft
  ) async -> QuickRecordSubmitOutcome {
    guard committedDraft.confirmedRecord != nil else {
      return .storageError(message: "缺少服务端已入账凭证，无法执行仅本地保存恢复。")
    }
    guard let session = authStore.activeSession,
          session.origin == committedDraft.origin,
          session.user.id == committedDraft.userID
    else {
      return .sessionInvalidated
    }

    let frozenScope = session.scope
    let partition = session.partition
    let partitionEpoch = await outboxStore.currentEpoch(for: partition)

    let taskID = UUID()
    let task = Task<QuickRecordSubmitOutcome, Never> { @MainActor [weak self] in
      guard let self else { return .sessionInvalidated }
      defer {
        self.activeSubmissionTasks.removeValue(forKey: taskID)
        if self.submittingDraftID == committedDraft.id {
          self.submittingDraftID = nil
        }
      }
      var draft = committedDraft
      self.submittingDraftID = draft.id
      draft.updatedAt = self.clock()
      let cacheKey = UnpersistedCommitKey(partition: partition, draftID: draft.id)

      do {
        try await self.outboxStore.upsertDraft(draft, for: partition, expectedEpoch: partitionEpoch)
        self.unpersistedConfirmedDrafts.removeValue(forKey: cacheKey)
        self.storageErrorMessage = nil
      } catch let error as OutboxStoreError where error == .partitionInvalidated {
        self.unpersistedConfirmedDrafts.removeValue(forKey: cacheKey)
        return .sessionInvalidated
      } catch {
        self.unpersistedConfirmedDrafts[cacheKey] = UnpersistedCommitEntry(
          draft: draft,
          partitionEpoch: partitionEpoch
        )
        self.storageErrorMessage = error.localizedDescription
        return .committedLocallyUnpersisted(
          draft: draft,
          replayed: false,
          message: error.localizedDescription
        )
      }

      await self.reloadCurrentPartition()
      return await self.finishStageTwoAndFinalize(
        draft: draft,
        replayed: false,
        frozenScope: frozenScope,
        partition: partition,
        partitionEpoch: partitionEpoch
      )
    }
    activeSubmissionTasks[taskID] = task
    return await task.value
  }

  private func runTrackedSubmission(
    id: UUID,
    frozenScope: SessionScope,
    partition: SubjectPartition,
    partitionEpoch: UInt64
  ) async -> QuickRecordSubmitOutcome {
    await reloadCurrentPartition()
    if let storageErrorMessage {
      return .storageError(message: storageErrorMessage)
    }
    guard !Task.isCancelled,
          authStore.isCurrentScope(frozenScope),
          var draft = drafts.first(where: { $0.id == id && $0.origin == partition.origin && $0.userID == partition.userID })
    else {
      return .sessionInvalidated
    }

    let now = clock()

    // HARD GUARD (item:893): Past 7d TTL with unconfirmed Stage 1 -> transition to unknown_after_7d and STOP!
    if draft.confirmedRecord == nil && (draft.status == .unknownAfter7d || draft.isPastIdempotencyTTL(now: now)) {
      draft.status = .unknownAfter7d
      draft.lastErrorCode = "idempotency_ttl_expired"
      draft.lastErrorMessage = "已超过服务端 7 天幂等保留窗口，无法自动确认此前是否已入账。请人工核对后再决定重新记账或丢弃，系统绝不换键重投。"
      draft.updatedAt = now
      try? await outboxStore.upsertDraft(draft, for: partition, expectedEpoch: partitionEpoch)
      await reloadCurrentPartition()
      return .stoppedUnknownAfter7d(draft: draft)
    }

    // P1-1: Freeze scope BEFORE awaiting any in-flight token rotation!
    let creds: LedgerAPIClient.RequestCredentials
    do {
      creds = try await authStore.resolveActiveCredentials(forFrozenScope: frozenScope)
    } catch {
      return .sessionInvalidated
    }
    guard !Task.isCancelled, authStore.isCurrentScope(frozenScope) else {
      return .sessionInvalidated
    }

    submittingDraftID = draft.id
    draft.status = .submitting
    draft.attemptCount += 1
    draft.lastAttemptAt = now
    draft.updatedAt = now
    do {
      try await outboxStore.upsertDraft(draft, for: partition, expectedEpoch: partitionEpoch)
    } catch let error as OutboxStoreError {
      if error == .partitionInvalidated { return .sessionInvalidated }
      storageErrorMessage = error.localizedDescription
      return .storageError(message: error.localizedDescription)
    } catch {
      return .storageError(message: error.localizedDescription)
    }
    await reloadCurrentPartition()

    // MARK: Stage 1 — Idempotent Record Commit (skipped if already confirmed!)
    var replayed = false
    if draft.confirmedRecord == nil {
      do {
        let confirmed = try await executeStageOne(draft: draft, credentials: creds)
        // P1-3: Always check `expectedEpoch` when persisting so an actively destroyed partition is NEVER recreated!
        draft.confirmedRecord = confirmed.link
        draft.lastErrorCode = nil
        draft.lastErrorMessage = nil
        draft.updatedAt = clock()

        guard !Task.isCancelled, authStore.isCurrentScope(frozenScope) else {
          // If partition was NOT actively destroyed (e.g. passive switch/logout keeping drafts), record confirmedRecord;
          // if partition WAS actively destroyed, `expectedEpoch` rejects the write cleanly!
          draft.status = draft.pendingAttachmentCount == 0 ? .confirmed : .pending
          try? await outboxStore.upsertDraft(draft, for: partition, expectedEpoch: partitionEpoch)
          return .sessionInvalidated
        }

        replayed = confirmed.replayed
        let cacheKey = UnpersistedCommitKey(partition: partition, draftID: draft.id)
        // Final polish #4: Cache server-confirmed commit BEFORE local persistence so ANY retry entry skips Stage 1!
        unpersistedConfirmedDrafts[cacheKey] = UnpersistedCommitEntry(
          draft: draft,
          partitionEpoch: partitionEpoch
        )
        do {
          try await outboxStore.upsertDraft(draft, for: partition, expectedEpoch: partitionEpoch)
          unpersistedConfirmedDrafts.removeValue(forKey: cacheKey)
          storageErrorMessage = nil
        } catch let error as OutboxStoreError where error == .partitionInvalidated {
          unpersistedConfirmedDrafts.removeValue(forKey: cacheKey)
          return .sessionInvalidated
        } catch {
          // R2 P1-5 + Final polish #4: Server ALREADY committed Stage 1! Keep in-memory commit cache and
          // return `.committedLocallyUnpersisted` so neither quick-record nor normal queue retry re-POSTs Stage 1.
          storageErrorMessage = error.localizedDescription
          if authStore.isCurrentScope(frozenScope), let onRecordConfirmed {
            await onRecordConfirmed()
          }
          return .committedLocallyUnpersisted(
            draft: draft,
            replayed: replayed,
            message: error.localizedDescription
          )
        }
        await reloadCurrentPartition()
      } catch let error as LedgerAPIError {
        return await handleStageOneError(
          error,
          draft: draft,
          partition: partition,
          partitionEpoch: partitionEpoch,
          credentials: creds
        )
      } catch is CancellationError {
        return .sessionInvalidated
      } catch {
        let apiErr = LedgerAPIError.networkError(message: error.localizedDescription, isOffline: true)
        return await handleStageOneError(
          apiErr,
          draft: draft,
          partition: partition,
          partitionEpoch: partitionEpoch,
          credentials: creds
        )
      }
    }

    return await finishStageTwoAndFinalize(
      draft: draft,
      replayed: replayed,
      frozenScope: frozenScope,
      partition: partition,
      partitionEpoch: partitionEpoch
    )
  }

  /// Executes Stage 2 receipt uploads (if any) and final local cleanup ONLY for an already-confirmed record.
  /// Stage 1 is structurally unreachable here.
  private func finishStageTwoAndFinalize(
    draft initialDraft: OutboxDraft,
    replayed: Bool,
    frozenScope: SessionScope,
    partition: SubjectPartition,
    partitionEpoch: UInt64
  ) async -> QuickRecordSubmitOutcome {
    var draft = initialDraft

    // MARK: Stage 2 — Receipt Attachments Upload (only pending/failed attachments, never re-runs Stage 1)
    if let paymentID = draft.confirmedRecord?.paymentID, draft.pendingAttachmentCount > 0 {
      var failedCount = 0
      var firstError: String?

      for idx in draft.stagedAttachments.indices where draft.stagedAttachments[idx].uploadStatus != .uploaded {
        guard !Task.isCancelled, authStore.isCurrentScope(frozenScope) else {
          return .sessionInvalidated
        }
        let stage2Creds: LedgerAPIClient.RequestCredentials
        do {
          stage2Creds = try await authStore.resolveActiveCredentials(forFrozenScope: frozenScope)
        } catch {
          return .sessionInvalidated
        }
        guard !Task.isCancelled, authStore.isCurrentScope(frozenScope) else {
          return .sessionInvalidated
        }

        let stagedItem = draft.stagedAttachments[idx]
        do {
          let fileData = try await outboxStore.readStagedAttachmentData(
            stagedItem,
            for: partition,
            expectedEpoch: partitionEpoch
          )
          let uploaded = try await api.uploadAttachment(
            spaceID: draft.spaceID,
            targetType: .payment,
            targetID: paymentID,
            filename: stagedItem.filename,
            mimeType: stagedItem.mimeType,
            data: fileData,
            credentials: stage2Creds
          )
          guard !Task.isCancelled, authStore.isCurrentScope(frozenScope) else {
            return .sessionInvalidated
          }
          draft.stagedAttachments[idx].uploadStatus = .uploaded
          draft.stagedAttachments[idx].uploadedFileID = uploaded.id
          draft.stagedAttachments[idx].lastError = nil
        } catch let error as OutboxStoreError where error == .partitionInvalidated {
          return .sessionInvalidated
        } catch let error as LedgerAPIError {
          if error.isSessionInvalidated {
            let evicted = await authStore.handlePassiveSessionInvalidation(for: stage2Creds, error: error)
            if evicted {
              draft.stagedAttachments[idx].uploadStatus = .failed
              draft.stagedAttachments[idx].lastError = error.localizedDescription
              draft.status = .pending
              draft.lastErrorCode = error.serverCode
              draft.lastErrorMessage = "账单已入账，但小票上传因会话失效中断；重登录后可仅补传小票。"
              draft.updatedAt = clock()
              try? await outboxStore.upsertDraft(draft, for: partition, expectedEpoch: partitionEpoch)
              await syncWithActiveSession()
              return .sessionInvalidated
            }
            // R2 P1-1: Stale tokenVersion 401 during rotation — session stayed alive; mark attachment for safe retry.
            failedCount += 1
            draft.stagedAttachments[idx].uploadStatus = .failed
            draft.stagedAttachments[idx].lastError = "令牌刚完成刷新，请重试补传小票。"
            if firstError == nil { firstError = draft.stagedAttachments[idx].lastError }
            continue
          }
          failedCount += 1
          draft.stagedAttachments[idx].uploadStatus = .failed
          draft.stagedAttachments[idx].lastError = error.localizedDescription
          if firstError == nil { firstError = error.localizedDescription }
        } catch is CancellationError {
          return .sessionInvalidated
        } catch {
          failedCount += 1
          draft.stagedAttachments[idx].uploadStatus = .failed
          draft.stagedAttachments[idx].lastError = error.localizedDescription
          if firstError == nil { firstError = error.localizedDescription }
        }
      }

      if failedCount > 0 {
        draft.status = .pending
        draft.lastErrorCode = "attachment_upload_partial"
        draft.lastErrorMessage = "账单已正式入账，但有 \(failedCount) 张小票上传失败（\(firstError ?? "请重试")）。重试仅补传小票，不会重复记账。"
        draft.updatedAt = clock()
        let cacheKey = UnpersistedCommitKey(partition: partition, draftID: draft.id)
        do {
          try await outboxStore.upsertDraft(draft, for: partition, expectedEpoch: partitionEpoch)
          unpersistedConfirmedDrafts.removeValue(forKey: cacheKey)
        } catch let error as OutboxStoreError where error == .partitionInvalidated {
          unpersistedConfirmedDrafts.removeValue(forKey: cacheKey)
          return .sessionInvalidated
        } catch {
          unpersistedConfirmedDrafts[cacheKey] = UnpersistedCommitEntry(
            draft: draft,
            partitionEpoch: partitionEpoch
          )
          storageErrorMessage = error.localizedDescription
          if authStore.isCurrentScope(frozenScope), let onRecordConfirmed {
            await onRecordConfirmed()
          }
          return .committedLocallyUnpersisted(
            draft: draft,
            replayed: replayed,
            message: error.localizedDescription
          )
        }
        await reloadCurrentPartition()
        if authStore.isCurrentScope(frozenScope), let onRecordConfirmed {
          await onRecordConfirmed()
        }
        return .recordConfirmedAttachmentsPartial(draft: draft, failedCount: failedCount)
      }
    }

    // Both Stage 1 and Stage 2 succeeded! Clean up staged files and remove from pending Outbox.
    let resourceID = draft.confirmedRecord?.resourceID ?? ""
    draft.status = .confirmed
    draft.updatedAt = clock()
    await outboxStore.removeStagedFiles(for: draft.stagedAttachments, partition: partition)
    try? await outboxStore.removeDraft(id: draft.id, for: partition, expectedEpoch: partitionEpoch)
    await reloadCurrentPartition()
    if authStore.isCurrentScope(frozenScope), let onRecordConfirmed {
      await onRecordConfirmed()
    }
    return .confirmed(resourceID: resourceID, replayed: replayed)
  }

  public func updateNeedsAttentionDraft(
    id: UUID,
    updatedPayload: OutboxRecordPayload
  ) async throws {
    guard let partition = authStore.activeSession?.partition,
          var draft = drafts.first(where: { $0.id == id }),
          draft.confirmedRecord == nil
    else {
      return
    }
    let epoch = await outboxStore.currentEpoch(for: partition)
    draft.payload = updatedPayload
    draft.status = .pending
    draft.lastErrorCode = nil
    draft.lastErrorMessage = nil
    draft.updatedAt = clock()
    try await outboxStore.upsertDraft(draft, for: partition, expectedEpoch: epoch)
    await reloadCurrentPartition()
  }

  public func discardDraft(id: UUID) async {
    guard let partition = authStore.activeSession?.partition else { return }
    unpersistedConfirmedDrafts.removeValue(forKey: UnpersistedCommitKey(partition: partition, draftID: id))
    let epoch = await outboxStore.currentEpoch(for: partition)
    do {
      try await outboxStore.removeDraft(id: id, for: partition, expectedEpoch: epoch)
    } catch let error as OutboxStoreError {
      storageErrorMessage = error.localizedDescription
    } catch {
      storageErrorMessage = error.localizedDescription
    }
    await reloadCurrentPartition()
  }

  // MARK: - Internal Helpers

  private func executeStageOne(
    draft: OutboxDraft,
    credentials: LedgerAPIClient.RequestCredentials
  ) async throws -> (link: ConfirmedRecordLink, replayed: Bool) {
    let now = clock()
    switch draft.payload {
    case .expense(let req):
      let res = try await api.recordPurchase(spaceID: draft.spaceID, payload: req, credentials: credentials)
      return (
        ConfirmedRecordLink(
          resourceID: res.payment.id,
          paymentID: res.payment.id,
          orderID: res.order.id,
          confirmedAt: now
        ),
        res.idempotentReplay ?? false
      )
    case .income(let req):
      let res = try await api.recordIncome(spaceID: draft.spaceID, payload: req, credentials: credentials)
      return (
        ConfirmedRecordLink(resourceID: res.income.id, confirmedAt: now),
        res.idempotentReplay ?? false
      )
    case .transfer(let req):
      let res = try await api.recordTransfer(spaceID: draft.spaceID, payload: req, credentials: credentials)
      return (
        ConfirmedRecordLink(resourceID: res.transfer.id, confirmedAt: now),
        res.idempotentReplay ?? false
      )
    case .refund(let req):
      let res = try await api.recordRefund(spaceID: draft.spaceID, payload: req, credentials: credentials)
      return (
        ConfirmedRecordLink(resourceID: res.refund.id, confirmedAt: now),
        res.idempotentReplay ?? false
      )
    }
  }

  private func handleStageOneError(
    _ error: LedgerAPIError,
    draft initialDraft: OutboxDraft,
    partition: SubjectPartition,
    partitionEpoch: UInt64,
    credentials: LedgerAPIClient.RequestCredentials
  ) async -> QuickRecordSubmitOutcome {
    var draft = initialDraft
    let now = clock()

    if error.isSessionInvalidated {
      // P1-1: Check both sessionGen AND tokenVersion! If old tokenVersion returned 401 during rotation, do NOT evict!
      draft.status = draft.isPastIdempotencyTTL(now: now) ? .unknownAfter7d : .pending
      draft.lastErrorCode = error.serverCode
      draft.lastErrorMessage = "会话已失效，草稿已保留；重新登录后请手动重试提交。"
      draft.updatedAt = now
      try? await outboxStore.upsertDraft(draft, for: partition, expectedEpoch: partitionEpoch)
      let evicted = await authStore.handlePassiveSessionInvalidation(for: credentials, error: error)
      if evicted {
        await syncWithActiveSession()
        return .sessionInvalidated
      }
      await reloadCurrentPartition()
      return .savedOffline(draft: draft)
    }

    // If cancelled or partition was actively destroyed while in flight, do NOT write back!
    guard !Task.isCancelled else {
      return .sessionInvalidated
    }

    if error.stopsOutboxQueueForAttention {
      draft.status = .needsAttention
      draft.lastErrorCode = error.serverCode
      draft.lastErrorMessage = error.localizedDescription
      draft.updatedAt = now
      do {
        try await outboxStore.upsertDraft(draft, for: partition, expectedEpoch: partitionEpoch)
      } catch let storeError as OutboxStoreError where storeError == .partitionInvalidated {
        return .sessionInvalidated
      } catch {}
      await reloadCurrentPartition()
      return .needsAttention(draft: draft, message: error.localizedDescription)
    }

    draft.status = draft.isPastIdempotencyTTL(now: now) ? .unknownAfter7d : .pending
    draft.lastErrorCode = error.serverCode ?? "network_offline"
    draft.lastErrorMessage = error.localizedDescription
    draft.updatedAt = now
    do {
      try await outboxStore.upsertDraft(draft, for: partition, expectedEpoch: partitionEpoch)
    } catch let storeError as OutboxStoreError where storeError == .partitionInvalidated {
      return .sessionInvalidated
    } catch {}
    await reloadCurrentPartition()

    if draft.status == .unknownAfter7d {
      return .stoppedUnknownAfter7d(draft: draft)
    }
    return .savedOffline(draft: draft)
  }

  private static func extractIdempotencyKey(from payload: OutboxRecordPayload) -> String {
    switch payload {
    case .expense(let r): return r.idempotencyKey
    case .income(let r): return r.idempotencyKey
    case .transfer(let r): return r.idempotencyKey
    case .refund(let r): return r.idempotencyKey
    }
  }
}
