import Foundation
import Observation

/// Explicit tri-state for Monthly Evidence Draft GET so network/server errors are NEVER treated
/// as an empty draft that could overwrite an existing server draft on save (P0-3).
public enum MonthlyEvidenceDraftLoadState: Equatable, Sendable {
  case idle
  case loading
  case loaded
  case failed(String)

  public var isLoaded: Bool {
    if case .loaded = self { return true }
    return false
  }

  public var failureReason: String? {
    if case .failed(let reason) = self { return reason }
    return nil
  }
}

/// Preview state explicitly bound to `(spaceID, month, previewHash)` so switching months can NEVER
/// carry a stale month's preview hash into a cross-month confirm request (P0-2).
public struct BoundMonthlyPreview: Equatable, Sendable {
  public let spaceID: String
  public let month: String
  public let previewHash: String
  public let response: MonthlyPreviewResponse

  public init(spaceID: String, month: String, previewHash: String, response: MonthlyPreviewResponse) {
    self.spaceID = spaceID
    self.month = month
    self.previewHash = previewHash
    self.response = response
  }
}

/// Frozen confirmation snapshot captured at the moment the user opens the confirm dialog (R2 P1-1).
/// Ensures a concurrent same-month refresh can NEVER silently substitute a newer `previewHash` and bypass server 409!
public struct MonthlyConfirmSnapshot: Equatable, Sendable {
  public let scope: SessionScope
  public let spaceID: String
  public let month: String
  public let previewHash: String

  public init(scope: SessionScope, spaceID: String, month: String, previewHash: String) {
    self.scope = scope
    self.spaceID = spaceID
    self.month = month
    self.previewHash = previewHash
  }
}

/// Manages Monthly Reconciliation per Space timezone (`GET /monthly/:month`,
/// `GET/POST /evidence-draft`, `POST /preview`, `POST /confirm`) with exact
/// `409 monthly_preview_changed` refresh-and-reconfirm protection (never blindly retries confirm!),
/// synchronous month-switch preview clearing (P0-2), and strict evidence-draft load gating (P0-3).
@MainActor
@Observable
public final class MonthlyStore {
  public let authStore: AuthSessionStore
  public let api: LedgerAPIClient
  public let clock: @Sendable () -> Date

  public var selectedMonth: String = ""
  public private(set) var boundPreview: BoundMonthlyPreview?
  public private(set) var evidenceDraft: MonthlyEvidenceDraftDTO?
  public private(set) var evidenceDraftLoadState: MonthlyEvidenceDraftLoadState = .idle
  public private(set) var versions: [MonthlyVersionSummaryDTO] = []
  public private(set) var selectedHistorySnapshot: MonthlySnapshotDTO?

  public var editableSources: [SourceControlInputDTO] = []
  public var editableStatements: [StatementEvidenceInputDTO] = []
  public var hasUnpreviewedEdits: Bool = false
  public var userConfirmedReview: Bool = false

  public private(set) var isLoading: Bool = false
  public private(set) var isSubmitting: Bool = false
  public private(set) var errorMessage: String?
  public private(set) var previewChangedNotice: String?
  public private(set) var lastConfirmedBanner: String?

  private var loadGeneration: UInt64 = 0
  private var activeLoadTask: Task<Void, Never>?
  private var cancellationHookID: UUID?
  private var spaceChangedHookID: UUID?

  public init(
    authStore: AuthSessionStore,
    api: LedgerAPIClient? = nil,
    clock: (@Sendable () -> Date)? = nil
  ) {
    self.authStore = authStore
    self.api = api ?? authStore.api
    self.clock = clock ?? authStore.clock

    self.cancellationHookID = authStore.registerSessionCancellationHook { [weak self] in
      self?.resetInMemoryState()
    }
    self.spaceChangedHookID = authStore.registerActiveSpaceChangedHook { [weak self] _ in
      self?.resetInMemoryState()
    }
  }

  /// Compatibility accessor that ONLY exposes a preview matching the currently selected month & space (P0-2).
  public var preview: MonthlyPreviewResponse? {
    guard let bp = boundPreview,
          bp.month == selectedMonth,
          !bp.previewHash.isEmpty,
          bp.response.after.month == selectedMonth,
          bp.spaceID == authStore.activeSession?.activeSpaceID,
          bp.response.after.spaceID == bp.spaceID
    else {
      return nil
    }
    return bp.response
  }

  /// True ONLY when evidence draft has loaded, a non-empty preview hash exists for `(activeSpaceID, selectedMonth)`,
  /// and there are no unpreviewed local edits (P0-2 + P0-3).
  public var isConfirmableForCurrentMonth: Bool {
    evidenceDraftLoadState.isLoaded
      && !hasUnpreviewedEdits
      && preview != nil
  }

  public func ensureDefaultMonth() {
    let tz = authStore.activeSession?.activeSpace?.timezone ?? "Asia/Shanghai"
    if selectedMonth.isEmpty {
      selectedMonth = SpaceDateHelper.currentMonth(now: clock(), timezoneIdentifier: tz)
    }
  }

  public func shiftMonth(delta: Int) async {
    ensureDefaultMonth()
    let nextMonth = SpaceDateHelper.shiftMonthString(selectedMonth, delta: delta)
    // P0-2: Synchronously clear previous month's preview, hash, draft, and versions BEFORE any `await`!
    clearCurrentMonthStateSynchronously()
    selectedMonth = nextMonth
    await loadCurrentMonth()
  }

  public func clearCurrentMonthStateSynchronously() {
    loadGeneration &+= 1
    activeLoadTask?.cancel()
    activeLoadTask = nil
    boundPreview = nil
    evidenceDraft = nil
    evidenceDraftLoadState = .idle
    versions = []
    selectedHistorySnapshot = nil
    editableSources = []
    editableStatements = []
    hasUnpreviewedEdits = false
    userConfirmedReview = false
    errorMessage = nil
    previewChangedNotice = nil
    lastConfirmedBanner = nil
    isLoading = false
    isSubmitting = false
  }

  public func cancelAllTasks() {
    loadGeneration &+= 1
    activeLoadTask?.cancel()
    activeLoadTask = nil
    isLoading = false
    isSubmitting = false
  }

  public func resetInMemoryState() {
    clearCurrentMonthStateSynchronously()
    selectedMonth = ""
  }

  public func markEvidenceEdited() {
    hasUnpreviewedEdits = true
    userConfirmedReview = false
  }

  /// Loads evidence draft (strict, fail-closed per P0-3), real-time preview, and confirmed version history for `selectedMonth`.
  public func loadCurrentMonth() async {
    guard let session = authStore.activeSession, let space = session.activeSpace else {
      resetInMemoryState()
      return
    }
    ensureDefaultMonth()
    let month = selectedMonth
    let frozenScope = session.scope
    let targetSpaceID = space.id

    // P0-2: If switching months or spaces, synchronously clear stale preview & draft state BEFORE any `await`.
    if boundPreview?.month != month || boundPreview?.spaceID != targetSpaceID {
      boundPreview = nil
      evidenceDraft = nil
      editableSources = []
      editableStatements = []
      versions = []
      selectedHistorySnapshot = nil
      hasUnpreviewedEdits = false
      userConfirmedReview = false
    }

    loadGeneration &+= 1
    let gen = loadGeneration
    activeLoadTask?.cancel()

    isLoading = true
    evidenceDraftLoadState = .loading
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
        if !Task.isCancelled,
           gen == self.loadGeneration,
           self.authStore.isCurrentScope(frozenScope),
           self.authStore.activeSession?.activeSpaceID == targetSpaceID {
          self.evidenceDraftLoadState = .failed(error.localizedDescription)
          self.errorMessage = error.localizedDescription
        }
        return
      }
      guard !Task.isCancelled,
            gen == self.loadGeneration,
            self.authStore.isCurrentScope(frozenScope),
            self.authStore.activeSession?.activeSpaceID == targetSpaceID,
            self.selectedMonth == month
      else {
        return
      }

      // P0-3: Fetch evidence draft strictly — NEVER swallow GET errors as an empty draft!
      let draftRes: MonthlyEvidenceDraftResponse
      do {
        draftRes = try await self.api.fetchMonthlyEvidenceDraft(
          spaceID: targetSpaceID,
          month: month,
          credentials: creds
        )
      } catch let error as LedgerAPIError {
        guard !Task.isCancelled, gen == self.loadGeneration else { return }
        if error.isSessionInvalidated {
          await self.authStore.handlePassiveSessionInvalidation(for: creds, error: error)
        } else if self.authStore.isCurrentScope(frozenScope),
                  self.authStore.activeSession?.activeSpaceID == targetSpaceID,
                  self.selectedMonth == month {
          self.boundPreview = nil
          self.evidenceDraft = nil
          self.editableSources = []
          self.editableStatements = []
          self.evidenceDraftLoadState = .failed(error.localizedDescription)
          self.errorMessage = "读取月度凭证草稿失败（已禁止编辑保存以防覆盖服务端已有草稿）：\(error.localizedDescription)"
        }
        return
      } catch is CancellationError {
        return
      } catch {
        guard !Task.isCancelled, gen == self.loadGeneration else { return }
        if self.authStore.isCurrentScope(frozenScope),
           self.authStore.activeSession?.activeSpaceID == targetSpaceID,
           self.selectedMonth == month {
          self.boundPreview = nil
          self.evidenceDraft = nil
          self.editableSources = []
          self.editableStatements = []
          self.evidenceDraftLoadState = .failed(error.localizedDescription)
          self.errorMessage = "读取月度凭证草稿失败（已禁止编辑保存以防覆盖服务端已有草稿）：\(error.localizedDescription)"
        }
        return
      }

      guard !Task.isCancelled,
            gen == self.loadGeneration,
            self.authStore.isCurrentScope(frozenScope),
            self.authStore.activeSession?.activeSpaceID == targetSpaceID,
            self.selectedMonth == month,
            draftRes.spaceID == targetSpaceID,
            draftRes.month == month
      else {
        return
      }

      let draft = draftRes.draft
      let sourcesToPreview = draft?.sources ?? []
      let statementsToPreview = draft?.statements ?? []
      self.evidenceDraft = draft
      self.editableSources = sourcesToPreview
      self.editableStatements = statementsToPreview
      self.evidenceDraftLoadState = .loaded

      do {
        async let previewReq = self.api.previewMonthlyReport(
          spaceID: targetSpaceID,
          month: month,
          sources: sourcesToPreview,
          statements: statementsToPreview,
          credentials: creds
        )
        async let versionsReq: [MonthlyVersionSummaryDTO]? = self.executeAuxiliary(credentials: creds) {
          try await self.api.listMonthlyVersions(
            spaceID: targetSpaceID,
            month: month,
            credentials: creds
          )
        }

        let freshPreview = try await previewReq
        let freshVersions = (await versionsReq) ?? []

        guard !Task.isCancelled,
              gen == self.loadGeneration,
              self.authStore.isCurrentScope(frozenScope),
              self.authStore.activeSession?.activeSpaceID == targetSpaceID,
              self.selectedMonth == month,
              freshPreview.after.spaceID == targetSpaceID,
              freshPreview.after.month == month,
              !freshPreview.previewHash.isEmpty
        else {
          return
        }
        self.boundPreview = BoundMonthlyPreview(
          spaceID: targetSpaceID,
          month: month,
          previewHash: freshPreview.previewHash,
          response: freshPreview
        )
        self.versions = freshVersions
        self.hasUnpreviewedEdits = false
        self.userConfirmedReview = false
        self.errorMessage = nil
      } catch let error as LedgerAPIError {
        guard !Task.isCancelled, gen == self.loadGeneration else { return }
        if error.isSessionInvalidated {
          await self.authStore.handlePassiveSessionInvalidation(for: creds, error: error)
        } else if self.authStore.isCurrentScope(frozenScope),
                  self.authStore.activeSession?.activeSpaceID == targetSpaceID,
                  self.selectedMonth == month {
          self.boundPreview = nil
          self.errorMessage = error.localizedDescription
        }
      } catch is CancellationError {
        return
      } catch {
        guard !Task.isCancelled, gen == self.loadGeneration else { return }
        if self.authStore.isCurrentScope(frozenScope),
           self.authStore.activeSession?.activeSpaceID == targetSpaceID,
           self.selectedMonth == month {
          self.boundPreview = nil
          self.errorMessage = error.localizedDescription
        }
      }
    }

    activeLoadTask = task
    await task.value
  }

  /// Re-computes real-time preview with current `editableSources` & `editableStatements`.
  @discardableResult
  public func refreshPreviewWithCurrentEvidence(
    boundScope: SessionScope? = nil,
    boundSpaceID: String? = nil
  ) async -> Bool {
    guard let session = authStore.activeSession, let space = session.activeSpace else { return false }
    let frozenScope = boundScope ?? session.scope
    let targetSpaceID = boundSpaceID ?? space.id
    guard authStore.isCurrentScope(frozenScope),
          authStore.activeSession?.activeSpaceID == targetSpaceID,
          evidenceDraftLoadState.isLoaded
    else {
      return false
    }
    ensureDefaultMonth()
    let month = selectedMonth
    let sources = editableSources
    let statements = editableStatements

    let creds: LedgerAPIClient.RequestCredentials
    do {
      creds = try await authStore.resolveActiveCredentials(forFrozenScope: frozenScope)
    } catch {
      return false
    }
    guard !Task.isCancelled,
          authStore.isCurrentScope(frozenScope),
          authStore.activeSession?.activeSpaceID == targetSpaceID,
          selectedMonth == month
    else {
      return false
    }

    isLoading = true
    errorMessage = nil
    defer { isLoading = false }

    do {
      async let previewReq = api.previewMonthlyReport(
        spaceID: targetSpaceID,
        month: month,
        sources: sources,
        statements: statements,
        credentials: creds
      )
      async let versionsReq: [MonthlyVersionSummaryDTO]? = executeAuxiliary(credentials: creds) {
        try await self.api.listMonthlyVersions(
          spaceID: targetSpaceID,
          month: month,
          credentials: creds
        )
      }
      let fresh = try await previewReq
      let freshVersions = (await versionsReq) ?? versions
      guard !Task.isCancelled,
            authStore.isCurrentScope(frozenScope),
            authStore.activeSession?.activeSpaceID == targetSpaceID,
            selectedMonth == month,
            fresh.after.spaceID == targetSpaceID,
            fresh.after.month == month,
            !fresh.previewHash.isEmpty
      else {
        return false
      }
      boundPreview = BoundMonthlyPreview(
        spaceID: targetSpaceID,
        month: month,
        previewHash: fresh.previewHash,
        response: fresh
      )
      versions = freshVersions
      hasUnpreviewedEdits = false
      userConfirmedReview = false
      return true
    } catch let error as LedgerAPIError {
      guard !Task.isCancelled else { return false }
      if error.isSessionInvalidated {
        await authStore.handlePassiveSessionInvalidation(for: creds, error: error)
      } else if authStore.isCurrentScope(frozenScope),
                authStore.activeSession?.activeSpaceID == targetSpaceID {
        errorMessage = error.localizedDescription
      }
      return false
    } catch {
      if authStore.isCurrentScope(frozenScope),
         authStore.activeSession?.activeSpaceID == targetSpaceID {
        errorMessage = error.localizedDescription
      }
      return false
    }
  }

  /// Saves evidence draft (`POST /monthly/:month/evidence-draft`) and updates real-time preview.
  /// P0-3: Strictly refuses to save unless GET evidence draft succeeded (including explicit `draft == nil`).
  @discardableResult
  public func saveEvidenceDraft(
    sources: [SourceControlInputDTO],
    statements: [StatementEvidenceInputDTO],
    boundScope: SessionScope,
    boundSpaceID: String,
    expectedMonth: String? = nil
  ) async -> Bool {
    guard authStore.isCurrentScope(boundScope),
          authStore.activeSession?.activeSpaceID == boundSpaceID
    else {
      return false
    }
    guard evidenceDraftLoadState.isLoaded else {
      errorMessage = "月度凭证草稿尚未成功加载，已阻止保存以防覆盖服务端已有草稿，请先重试加载。"
      return false
    }
    ensureDefaultMonth()
    let month = selectedMonth
    if let expectedMonth, expectedMonth != month {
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
          authStore.activeSession?.activeSpaceID == boundSpaceID,
          selectedMonth == month
    else {
      return false
    }

    isSubmitting = true
    errorMessage = nil
    defer { isSubmitting = false }

    do {
      let saved = try await api.saveMonthlyEvidenceDraft(
        spaceID: boundSpaceID,
        month: month,
        sources: sources,
        statements: statements,
        credentials: creds
      )
      guard !Task.isCancelled,
            authStore.isCurrentScope(boundScope),
            authStore.activeSession?.activeSpaceID == boundSpaceID,
            selectedMonth == month,
            saved.spaceID == boundSpaceID,
            saved.month == month
      else {
        return false
      }
      evidenceDraft = saved.draft
      evidenceDraftLoadState = .loaded
      editableSources = sources
      editableStatements = statements
      previewChangedNotice = nil
      _ = await refreshPreviewWithCurrentEvidence(boundScope: boundScope, boundSpaceID: boundSpaceID)
      return true
    } catch let error as LedgerAPIError {
      guard !Task.isCancelled else { return false }
      if error.isSessionInvalidated {
        await authStore.handlePassiveSessionInvalidation(for: creds, error: error)
      } else if authStore.isCurrentScope(boundScope),
                authStore.activeSession?.activeSpaceID == boundSpaceID {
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

  /// Confirms using an explicitly frozen `MonthlyConfirmSnapshot` captured when opening the confirm dialog (R2 P1-1).
  @discardableResult
  public func confirmSnapshot(_ snapshot: MonthlyConfirmSnapshot) async -> MonthlyConfirmResponse? {
    await confirmCurrentPreview(
      boundScope: snapshot.scope,
      boundSpaceID: snapshot.spaceID,
      expectedMonth: snapshot.month,
      expectedPreviewHash: snapshot.previewHash
    )
  }

  /// Confirms and saves the monthly report snapshot.
  /// CRITICAL:
  /// - P0-2 + R2 P1-1: Enforces `userConfirmedReview == true`, `boundPreview.month == selectedMonth == expectedMonth == report.month`,
  ///   and exact `expectedPreviewHash == boundPreview.previewHash` (never substitutes a newer hash on same-month refresh!).
  /// - On `409 monthly_preview_changed`, resets `userConfirmedReview = false`, displays an explicit
  ///   diff-changed notice, and automatically refreshes the latest preview — NEVER blindly resubmits `confirm`!
  @discardableResult
  public func confirmCurrentPreview(
    boundScope: SessionScope,
    boundSpaceID: String,
    expectedMonth: String? = nil,
    expectedPreviewHash: String? = nil
  ) async -> MonthlyConfirmResponse? {
    guard authStore.isCurrentScope(boundScope),
          authStore.activeSession?.activeSpaceID == boundSpaceID,
          evidenceDraftLoadState.isLoaded,
          userConfirmedReview,
          !hasUnpreviewedEdits,
          let bp = boundPreview,
          !bp.previewHash.isEmpty,
          bp.spaceID == boundSpaceID,
          bp.response.after.spaceID == boundSpaceID,
          bp.month == selectedMonth,
          bp.response.after.month == selectedMonth,
          (expectedMonth == nil || expectedMonth == bp.month),
          (expectedPreviewHash == nil || (!expectedPreviewHash!.isEmpty && expectedPreviewHash == bp.previewHash))
    else {
      return nil
    }

    let month = bp.month
    let sources = editableSources
    let statements = editableStatements
    let previewHash = bp.previewHash

    let creds: LedgerAPIClient.RequestCredentials
    do {
      creds = try await authStore.resolveActiveCredentials(forFrozenScope: boundScope)
    } catch {
      return nil
    }
    guard !Task.isCancelled,
          authStore.isCurrentScope(boundScope),
          authStore.activeSession?.activeSpaceID == boundSpaceID,
          selectedMonth == month,
          boundPreview?.month == month,
          boundPreview?.previewHash == previewHash
    else {
      return nil
    }

    isSubmitting = true
    errorMessage = nil
    previewChangedNotice = nil
    lastConfirmedBanner = nil
    defer { isSubmitting = false }

    do {
      let confirmed = try await api.confirmMonthlyReport(
        spaceID: boundSpaceID,
        month: month,
        sources: sources,
        statements: statements,
        previewHash: previewHash,
        credentials: creds
      )
      guard !Task.isCancelled,
            authStore.isCurrentScope(boundScope),
            authStore.activeSession?.activeSpaceID == boundSpaceID,
            selectedMonth == month
      else {
        return nil
      }
      userConfirmedReview = false
      lastConfirmedBanner = "月度对账 v\(confirmed.version) 已确认保存。"
      _ = await refreshPreviewWithCurrentEvidence(boundScope: boundScope, boundSpaceID: boundSpaceID)
      return confirmed
    } catch let error as LedgerAPIError {
      guard !Task.isCancelled else { return nil }
      if error.isSessionInvalidated {
        await authStore.handlePassiveSessionInvalidation(for: creds, error: error)
        return nil
      }
      guard authStore.isCurrentScope(boundScope),
            authStore.activeSession?.activeSpaceID == boundSpaceID,
            selectedMonth == month
      else {
        return nil
      }
      if error.isMonthlyPreviewChanged {
        userConfirmedReview = false
        previewChangedNotice = error.localizedDescription
        _ = await refreshPreviewWithCurrentEvidence(boundScope: boundScope, boundSpaceID: boundSpaceID)
      } else {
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

  public func loadHistorySnapshot(version: Int) async {
    guard let session = authStore.activeSession, let space = session.activeSpace else { return }
    let frozenScope = session.scope
    let targetSpaceID = space.id
    let month = selectedMonth
    let creds: LedgerAPIClient.RequestCredentials
    do {
      creds = try await authStore.resolveActiveCredentials(forFrozenScope: frozenScope)
    } catch {
      return
    }
    guard !Task.isCancelled,
          authStore.isCurrentScope(frozenScope),
          authStore.activeSession?.activeSpaceID == targetSpaceID,
          selectedMonth == month
    else {
      return
    }

    do {
      let snapshot = try await api.fetchMonthlySnapshot(
        spaceID: targetSpaceID,
        month: month,
        version: version,
        credentials: creds
      )
      guard !Task.isCancelled,
            authStore.isCurrentScope(frozenScope),
            authStore.activeSession?.activeSpaceID == targetSpaceID,
            selectedMonth == month
      else {
        return
      }
      selectedHistorySnapshot = snapshot
    } catch let error as LedgerAPIError {
      if !Task.isCancelled && error.isSessionInvalidated {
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

  private func executeAuxiliary<T: Sendable>(
    credentials: LedgerAPIClient.RequestCredentials,
    operation: () async throws -> T
  ) async -> T? {
    do {
      return try await operation()
    } catch let error as LedgerAPIError {
      if !Task.isCancelled && error.isSessionInvalidated {
        await authStore.handlePassiveSessionInvalidation(for: credentials, error: error)
      }
      return nil
    } catch {
      return nil
    }
  }
}
