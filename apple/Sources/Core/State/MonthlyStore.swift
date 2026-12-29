import Foundation
import Observation

/// Manages Monthly Reconciliation per Space timezone (`GET /monthly/:month`,
/// `GET/POST /evidence-draft`, `POST /preview`, `POST /confirm`) with exact
/// `409 monthly_preview_changed` refresh-and-reconfirm protection (never blindly retries confirm!).
@MainActor
@Observable
public final class MonthlyStore {
  public let authStore: AuthSessionStore
  public let api: LedgerAPIClient
  public let clock: @Sendable () -> Date

  public var selectedMonth: String = ""
  public private(set) var preview: MonthlyPreviewResponse?
  public private(set) var evidenceDraft: MonthlyEvidenceDraftDTO?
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

  public func ensureDefaultMonth() {
    let tz = authStore.activeSession?.activeSpace?.timezone ?? "Asia/Shanghai"
    if selectedMonth.isEmpty {
      selectedMonth = SpaceDateHelper.currentMonth(now: clock(), timezoneIdentifier: tz)
    }
  }

  public func shiftMonth(delta: Int) async {
    ensureDefaultMonth()
    selectedMonth = SpaceDateHelper.shiftMonthString(selectedMonth, delta: delta)
    selectedHistorySnapshot = nil
    previewChangedNotice = nil
    lastConfirmedBanner = nil
    userConfirmedReview = false
    await loadCurrentMonth()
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
    selectedMonth = ""
    preview = nil
    evidenceDraft = nil
    versions = []
    selectedHistorySnapshot = nil
    editableSources = []
    editableStatements = []
    hasUnpreviewedEdits = false
    userConfirmedReview = false
    errorMessage = nil
    previewChangedNotice = nil
    lastConfirmedBanner = nil
  }

  public func markEvidenceEdited() {
    hasUnpreviewedEdits = true
    userConfirmedReview = false
  }

  /// Loads evidence draft, real-time preview, and confirmed version history for `selectedMonth`.
  public func loadCurrentMonth() async {
    guard let session = authStore.activeSession, let space = session.activeSpace else {
      resetInMemoryState()
      return
    }
    ensureDefaultMonth()
    let month = selectedMonth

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
        let draftRes: MonthlyEvidenceDraftResponse? = await self.executeAuxiliary(credentials: creds) {
          try await self.api.fetchMonthlyEvidenceDraft(
            spaceID: targetSpaceID,
            month: month,
            credentials: creds
          )
        }
        guard !Task.isCancelled,
              gen == self.loadGeneration,
              self.authStore.isCurrentScope(frozenScope),
              self.authStore.activeSession?.activeSpaceID == targetSpaceID
        else {
          return
        }
        let draft = draftRes?.draft
        let sourcesToPreview = draft?.sources ?? []
        let statementsToPreview = draft?.statements ?? []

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
              freshPreview.after.spaceID == targetSpaceID
        else {
          return
        }
        self.evidenceDraft = draft
        self.editableSources = sourcesToPreview
        self.editableStatements = statementsToPreview
        self.preview = freshPreview
        self.versions = freshVersions
        self.hasUnpreviewedEdits = false
        self.userConfirmedReview = false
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
          authStore.activeSession?.activeSpaceID == targetSpaceID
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
          authStore.activeSession?.activeSpaceID == targetSpaceID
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
            fresh.after.spaceID == targetSpaceID
      else {
        return false
      }
      preview = fresh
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
  @discardableResult
  public func saveEvidenceDraft(
    sources: [SourceControlInputDTO],
    statements: [StatementEvidenceInputDTO],
    boundScope: SessionScope,
    boundSpaceID: String
  ) async -> Bool {
    guard authStore.isCurrentScope(boundScope),
          authStore.activeSession?.activeSpaceID == boundSpaceID
    else {
      return false
    }
    ensureDefaultMonth()
    let month = selectedMonth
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
      let saved = try await api.saveMonthlyEvidenceDraft(
        spaceID: boundSpaceID,
        month: month,
        sources: sources,
        statements: statements,
        credentials: creds
      )
      guard !Task.isCancelled,
            authStore.isCurrentScope(boundScope),
            authStore.activeSession?.activeSpaceID == boundSpaceID
      else {
        return false
      }
      evidenceDraft = saved.draft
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

  /// Confirms and saves the monthly report snapshot.
  /// CRITICAL: On `409 monthly_preview_changed`, resets `userConfirmedReview = false`, displays an explicit
  /// diff-changed notice, and automatically refreshes the latest preview — NEVER blindly resubmits `confirm`!
  @discardableResult
  public func confirmCurrentPreview(
    boundScope: SessionScope,
    boundSpaceID: String
  ) async -> MonthlyConfirmResponse? {
    guard authStore.isCurrentScope(boundScope),
          authStore.activeSession?.activeSpaceID == boundSpaceID,
          let currentPreview = preview,
          !hasUnpreviewedEdits
    else {
      return nil
    }

    let month = currentPreview.after.month
    let sources = editableSources
    let statements = editableStatements
    let previewHash = currentPreview.previewHash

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
            authStore.activeSession?.activeSpaceID == boundSpaceID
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
            authStore.activeSession?.activeSpaceID == boundSpaceID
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
          authStore.activeSession?.activeSpaceID == targetSpaceID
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
            authStore.activeSession?.activeSpaceID == targetSpaceID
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
