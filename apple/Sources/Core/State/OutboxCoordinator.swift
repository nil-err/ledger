import Foundation
import Observation

public enum QuickRecordSubmitOutcome: Equatable, Sendable {
  case confirmed(resourceID: String, replayed: Bool)
  case savedOffline(draft: OutboxDraft)
  case recordConfirmedAttachmentsPartial(draft: OutboxDraft, failedCount: Int)
  case stoppedUnknownAfter7d(draft: OutboxDraft)
  case needsAttention(draft: OutboxDraft, message: String)
  case sessionInvalidated
}

/// Orchestrates 2-phase idempotent quick record commits (Stage 1: record -> Stage 2: receipts)
/// and the persistent per-(originHash, userId) Offline Outbox queue.
///
/// Key invariants (aligned with item:893 & Red-Team C1):
/// - Drafts are strictly partitioned by `(originHash, userId)`. Switching to Account B makes Account A's
///   drafts 100% invisible and unreadable.
/// - Re-logging in as Account A reloads pending drafts for explicit MANUAL retry (never blindly auto-submitting).
/// - Unconfirmed drafts are NEVER included in official Overview totals.
/// - Past 7-day idempotency TTL (`createdAt + 7d`) with uncertain result transitions to `.unknownAfter7d`
///   and STOPS the queue for human reconciliation — NEVER rotating `idempotency_key` to blindly re-post.
/// - Stage 2 attachment failure keeps `confirmedRecord` so retry ONLY uploads missing receipts (never double-posts Stage 1).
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
  public var onRecordConfirmed: (() async -> Void)?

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
  }

  public var unfinishedDrafts: [OutboxDraft] {
    drafts.filter(\.isUnfinished)
  }

  public var unfinishedCount: Int {
    unfinishedDrafts.count
  }

  public var hasStoppedAttentionDrafts: Bool {
    unfinishedDrafts.contains { $0.status == .unknownAfter7d || $0.status == .needsAttention }
  }

  /// Synchronizes visible in-memory drafts strictly with the authenticated `(originHash, userId)` partition.
  /// When signed out, clears memory ONLY (never deletes disk drafts!).
  public func syncWithActiveSession() async {
    guard let partition = authStore.activeSession?.partition else {
      activePartition = nil
      drafts = []
      submittingDraftID = nil
      return
    }
    activePartition = partition
    drafts = await outboxStore.loadDrafts(for: partition, now: clock())
  }

  /// Refreshes drafts and re-evaluates 7-day idempotency TTLs against current clock.
  public func reloadCurrentPartition() async {
    guard let partition = authStore.activeSession?.partition else {
      activePartition = nil
      drafts = []
      return
    }
    activePartition = partition
    drafts = await outboxStore.loadDrafts(for: partition, now: clock())
  }

  // MARK: - New Quick Record Submission (Stage 1 + Stage 2 + Offline Outbox Fallback)

  public func submitNewRecord(
    space: SpaceDTO,
    payload: OutboxRecordPayload,
    attachments: [PendingUploadAttachment] = [],
    idempotencyKey: String? = nil
  ) async throws -> QuickRecordSubmitOutcome {
    guard let session = authStore.activeSession else {
      return .sessionInvalidated
    }

    let now = clock()
    let partition = session.partition
    let key = idempotencyKey ?? Self.extractIdempotencyKey(from: payload)
    let staged = try await outboxStore.stageAttachments(attachments, for: partition)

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

    try await outboxStore.upsertDraft(draft, for: partition)
    await reloadCurrentPartition()
    return await submitDraft(id: draft.id)
  }

  /// Explicitly triggered by user tap to retry a specific Outbox draft using its ORIGINAL `idempotency_key`.
  /// Strictly refuses blind retry if past 7-day server TTL (`unknown_after_7d`).
  public func submitDraft(id: UUID) async -> QuickRecordSubmitOutcome {
    guard let session = authStore.activeSession else {
      return .sessionInvalidated
    }
    let creds = session.credentials
    let partition = session.partition

    await reloadCurrentPartition()
    guard var draft = drafts.first(where: { $0.id == id && $0.origin == partition.origin && $0.userID == partition.userID }) else {
      return .sessionInvalidated
    }

    let now = clock()

    // HARD GUARD (item:893): Past 7d TTL with unconfirmed Stage 1 -> transition to unknown_after_7d and STOP!
    // NEVER generate a new idempotency_key to blindly re-post!
    if draft.confirmedRecord == nil && (draft.status == .unknownAfter7d || draft.isPastIdempotencyTTL(now: now)) {
      draft.status = .unknownAfter7d
      draft.lastErrorCode = "idempotency_ttl_expired"
      draft.lastErrorMessage = "已超过服务端 7 天幂等保留窗口，无法自动确认此前是否已入账。请人工核对后再决定重新记账或丢弃，系统绝不换键重投。"
      draft.updatedAt = now
      try? await outboxStore.upsertDraft(draft, for: partition)
      await reloadCurrentPartition()
      return .stoppedUnknownAfter7d(draft: draft)
    }

    submittingDraftID = draft.id
    draft.status = .submitting
    draft.attemptCount += 1
    draft.lastAttemptAt = now
    draft.updatedAt = now
    try? await outboxStore.upsertDraft(draft, for: partition)
    await reloadCurrentPartition()

    defer {
      if submittingDraftID == draft.id {
        submittingDraftID = nil
      }
    }

    // MARK: Stage 1 — Idempotent Record Commit (skipped if already confirmed!)
    var replayed = false
    if draft.confirmedRecord == nil {
      do {
        let confirmed = try await executeStageOne(draft: draft, credentials: creds)
        // Re-check scope after network await (C1)
        guard authStore.isCurrentScope(creds.scope) else {
          // Record actually succeeded on server; persist confirmedRecord safely under original partition so it's never double-posted!
          draft.confirmedRecord = confirmed.link
          draft.status = draft.pendingAttachmentCount == 0 ? .confirmed : .pending
          draft.updatedAt = clock()
          try? await outboxStore.upsertDraft(draft, for: partition)
          return .sessionInvalidated
        }
        replayed = confirmed.replayed
        draft.confirmedRecord = confirmed.link
        draft.lastErrorCode = nil
        draft.lastErrorMessage = nil
        draft.updatedAt = clock()
        try? await outboxStore.upsertDraft(draft, for: partition)
        await reloadCurrentPartition()
      } catch let error as LedgerAPIError {
        return await handleStageOneError(error, draft: draft, partition: partition, scope: creds.scope)
      } catch {
        let apiErr = LedgerAPIError.networkError(message: error.localizedDescription, isOffline: true)
        return await handleStageOneError(apiErr, draft: draft, partition: partition, scope: creds.scope)
      }
    }

    // MARK: Stage 2 — Receipt Attachments Upload (only pending/failed attachments, never re-runs Stage 1)
    if let paymentID = draft.confirmedRecord?.paymentID, draft.pendingAttachmentCount > 0 {
      var failedCount = 0
      var firstError: String?

      for idx in draft.stagedAttachments.indices where draft.stagedAttachments[idx].uploadStatus != .uploaded {
        let stagedItem = draft.stagedAttachments[idx]
        do {
          let fileData = try await outboxStore.readStagedAttachmentData(stagedItem, for: partition)
          let uploaded = try await api.uploadAttachment(
            spaceID: draft.spaceID,
            targetType: .payment,
            targetID: paymentID,
            filename: stagedItem.filename,
            mimeType: stagedItem.mimeType,
            data: fileData,
            credentials: creds
          )
          draft.stagedAttachments[idx].uploadStatus = .uploaded
          draft.stagedAttachments[idx].uploadedFileID = uploaded.id
          draft.stagedAttachments[idx].lastError = nil
        } catch let error as LedgerAPIError {
          if error.isSessionInvalidated {
            draft.stagedAttachments[idx].uploadStatus = .failed
            draft.stagedAttachments[idx].lastError = error.localizedDescription
            draft.status = .pending
            draft.lastErrorCode = error.serverCode
            draft.lastErrorMessage = "账单已入账，但小票上传因会话失效中断；重登录后可仅补传小票。"
            draft.updatedAt = clock()
            try? await outboxStore.upsertDraft(draft, for: partition)
            await authStore.handlePassiveSessionInvalidation(for: creds.scope, error: error)
            await syncWithActiveSession()
            return .sessionInvalidated
          }
          failedCount += 1
          draft.stagedAttachments[idx].uploadStatus = .failed
          draft.stagedAttachments[idx].lastError = error.localizedDescription
          if firstError == nil { firstError = error.localizedDescription }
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
        try? await outboxStore.upsertDraft(draft, for: partition)
        await reloadCurrentPartition()
        if let onRecordConfirmed { await onRecordConfirmed() }
        return .recordConfirmedAttachmentsPartial(draft: draft, failedCount: failedCount)
      }
    }

    // Both Stage 1 and Stage 2 succeeded! Clean up staged files and remove from pending Outbox.
    let resourceID = draft.confirmedRecord?.resourceID ?? ""
    draft.status = .confirmed
    draft.updatedAt = clock()
    await outboxStore.removeStagedFiles(for: draft.stagedAttachments, partition: partition)
    try? await outboxStore.removeDraft(id: draft.id, for: partition)
    await reloadCurrentPartition()
    if let onRecordConfirmed { await onRecordConfirmed() }
    return .confirmed(resourceID: resourceID, replayed: replayed)
  }

  /// Updates an unconfirmed draft's payload (preserving its original `idempotencyKey` if unmodified or creating a clean edit).
  /// Note: Editing an unconfirmed `.needsAttention` draft resets it to `.pending` with a fresh `idempotencyKey` ONLY when
  /// the user explicitly edits fields to fix a server rejection (e.g. `409 idempotency_conflict` / invalid field).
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
    draft.payload = updatedPayload
    draft.status = .pending
    draft.lastErrorCode = nil
    draft.lastErrorMessage = nil
    draft.updatedAt = clock()
    try await outboxStore.upsertDraft(draft, for: partition)
    await reloadCurrentPartition()
  }

  /// Discards a draft (and deletes any staged receipt files) from the current user's partition.
  public func discardDraft(id: UUID) async {
    guard let partition = authStore.activeSession?.partition else { return }
    try? await outboxStore.removeDraft(id: id, for: partition)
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
    scope: SessionScope
  ) async -> QuickRecordSubmitOutcome {
    var draft = initialDraft
    let now = clock()

    if error.isSessionInvalidated {
      // Passive 401: preserve draft as `.pending` in original partition, then evict session!
      draft.status = draft.isPastIdempotencyTTL(now: now) ? .unknownAfter7d : .pending
      draft.lastErrorCode = error.serverCode
      draft.lastErrorMessage = "会话已失效，草稿已保留；重新登录后请手动重试提交。"
      draft.updatedAt = now
      try? await outboxStore.upsertDraft(draft, for: partition)
      await authStore.handlePassiveSessionInvalidation(for: scope, error: error)
      await syncWithActiveSession()
      return .sessionInvalidated
    }

    if error.stopsOutboxQueueForAttention {
      draft.status = .needsAttention
      draft.lastErrorCode = error.serverCode
      draft.lastErrorMessage = error.localizedDescription
      draft.updatedAt = now
      try? await outboxStore.upsertDraft(draft, for: partition)
      await reloadCurrentPartition()
      return .needsAttention(draft: draft, message: error.localizedDescription)
    }

    // Transient network / offline / 5xx error: keep as explicit pending draft.
    draft.status = draft.isPastIdempotencyTTL(now: now) ? .unknownAfter7d : .pending
    draft.lastErrorCode = error.serverCode ?? "network_offline"
    draft.lastErrorMessage = error.localizedDescription
    draft.updatedAt = now
    try? await outboxStore.upsertDraft(draft, for: partition)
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
