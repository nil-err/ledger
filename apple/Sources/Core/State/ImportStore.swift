import Foundation
import Observation

/// Explicit context bound BEFORE opening a file picker / drop / open-in action for statement import.
/// Callbacks MUST validate this context and NEVER fall back to `authStore.currentScope`.
public struct BoundStatementImportContext: Equatable, Sendable {
  public let expectedScope: SessionScope
  public let spaceID: String

  public init(expectedScope: SessionScope, spaceID: String) {
    self.expectedScope = expectedScope
    self.spaceID = spaceID
  }

  @MainActor
  public func isValid(in authStore: AuthSessionStore) -> Bool {
    authStore.isCurrentScope(expectedScope)
      && !authStore.shouldObscureContent
      && authStore.activeSession?.activeSpaceID == spaceID
  }
}

public struct ImportCommitProgress: Equatable, Sendable {
  public let processed: Int
  public let total: Int

  public init(processed: Int, total: Int) {
    self.processed = processed
    self.total = total
  }
}

/// Coordinates statement import batches, mapping profiles, offline JSC engine calls,
/// chunked draft upload, and explicit human-confirmed `commit` / `rollback`.
/// Security invariants:
/// - NEVER stores decryption passwords (passwords stay ephemeral in `StatementUploadSheet` local `@State` and are wiped immediately).
/// - Strictly binds every file picker / upload / commit / rollback to `(frozenScope, spaceID)`.
/// - Never automatically commits imported drafts; `commitBatch` is ONLY invoked after explicit user confirmation dialog.
@MainActor
@Observable
public final class ImportStore {
  public let authStore: AuthSessionStore
  public let api: LedgerAPIClient
  public let engine: StatementEngineBridge

  public private(set) var batches: [ImportBatchDTO] = []
  public private(set) var mappingProfiles: [ImportMappingProfileDTO] = []
  public private(set) var selectedBatch: ImportBatchDTO?
  public private(set) var selectedBatchRecords: [ImportSourceRecordDTO] = []
  public private(set) var recordsTotalCount: Int = 0
  public private(set) var loadedDetailBatchID: String?
  public private(set) var detailLoadFailed: Bool = false
  public private(set) var detailErrorMessage: String?
  public var dispositionFilter: ImportRecordDisposition? = nil

  public private(set) var isLoadingList: Bool = false
  public private(set) var isLoadingBatchDetail: Bool = false
  public private(set) var isUploadingDraft: Bool = false
  public private(set) var uploadProgressMessage: String?
  public private(set) var isCommittingOrRollingBack: Bool = false
  public private(set) var commitProgress: ImportCommitProgress?
  public private(set) var errorMessage: String?

  /// Transient incoming file received via `fileImporter`, `.onOpenURL`, or macOS drag-and-drop.
  /// Always paired with explicit `BoundStatementImportContext` and cleared on space/session change or privacy mask.
  public private(set) var pendingIncomingFile: IncomingStatementFile?
  public private(set) var pendingIncomingContext: BoundStatementImportContext?
  /// Monotonically incremented whenever `pendingIncomingFile` changes or clears so open sheets wipe stale parsed caches (R2 P0).
  public private(set) var incomingFileGeneration: UInt64 = 0

  public var onDataMutated: (() async -> Void)?

  private var loadGeneration: UInt64 = 0
  private var detailLoadGeneration: UInt64 = 0
  private var activeListTask: Task<Void, Never>?
  private var activeDetailTask: Task<Void, Never>?
  private var activeOriginalDownloadTask: Task<URL?, Never>?
  private var cancellationHookID: UUID?
  private var spaceChangedHookID: UUID?

  public init(
    authStore: AuthSessionStore,
    api: LedgerAPIClient? = nil,
    engine: StatementEngineBridge = StatementEngineBridge()
  ) {
    self.authStore = authStore
    self.api = api ?? authStore.api
    self.engine = engine

    self.cancellationHookID = authStore.registerSessionCancellationHook { [weak self] in
      self?.resetInMemoryState()
    }
    self.spaceChangedHookID = authStore.registerActiveSpaceChangedHook { [weak self] _ in
      self?.resetInMemoryState()
    }
  }

  /// Returns `true` ONLY when `batchID` detail & rows have freshly succeeded for `(scope, spaceID)` (P0-1).
  public func isDetailLoaded(for batchID: String, scope: SessionScope, spaceID: String) -> Bool {
    !isLoadingBatchDetail
      && !detailLoadFailed
      && loadedDetailBatchID == batchID
      && selectedBatch?.id == batchID
      && selectedBatch?.spaceID == spaceID
      && authStore.isCurrentScope(scope)
      && authStore.activeSession?.activeSpaceID == spaceID
  }

  /// Immediately cancels any in-flight original download and synchronously invalidates/wipes QuickLook temp files (P1-2).
  public func cancelOriginalDownloadAndInvalidateQuickLook() {
    activeOriginalDownloadTask?.cancel()
    activeOriginalDownloadTask = nil
    authStore.quickLookStore.invalidateAndClearSynchronously()
  }

  public func cancelAllTasks() {
    loadGeneration &+= 1
    detailLoadGeneration &+= 1
    activeListTask?.cancel()
    activeListTask = nil
    activeDetailTask?.cancel()
    activeDetailTask = nil
    cancelOriginalDownloadAndInvalidateQuickLook()
    isLoadingList = false
    isLoadingBatchDetail = false
    isUploadingDraft = false
    uploadProgressMessage = nil
    isCommittingOrRollingBack = false
    commitProgress = nil
  }

  public func resetInMemoryState() {
    cancelAllTasks()
    batches = []
    mappingProfiles = []
    selectedBatch = nil
    selectedBatchRecords = []
    recordsTotalCount = 0
    loadedDetailBatchID = nil
    detailLoadFailed = false
    detailErrorMessage = nil
    dispositionFilter = nil
    errorMessage = nil
    clearPendingIncomingFile()
  }

  public func clearPendingIncomingFile() {
    incomingFileGeneration &+= 1
    pendingIncomingFile = nil
    pendingIncomingContext = nil
  }

  /// Captures an explicit import context before opening a file importer or accepting drag/open-in files.
  public func makeCurrentImportContext() -> BoundStatementImportContext? {
    guard let scope = authStore.currentScope,
          let spaceID = authStore.activeSession?.activeSpaceID,
          !authStore.shouldObscureContent
    else {
      return nil
    }
    return BoundStatementImportContext(expectedScope: scope, spaceID: spaceID)
  }

  /// Stages an incoming statement file ONLY if the explicitly bound `(scope, spaceID)` is still active.
  @discardableResult
  public func acceptIncomingFile(
    _ file: IncomingStatementFile,
    context: BoundStatementImportContext?
  ) -> Bool {
    guard let context, context.isValid(in: authStore) else {
      return false
    }
    do {
      try StatementEngineBridge.validateIncomingFile(filename: file.filename, byteCount: file.data.count)
    } catch {
      errorMessage = error.localizedDescription
      return false
    }
    errorMessage = nil
    incomingFileGeneration &+= 1
    pendingIncomingFile = file
    pendingIncomingContext = context
    return true
  }

  public func loadList() async {
    guard let session = authStore.activeSession, let space = session.activeSpace else {
      resetInMemoryState()
      return
    }

    loadGeneration &+= 1
    let gen = loadGeneration
    activeListTask?.cancel()

    let frozenScope = session.scope
    let targetSpaceID = space.id
    isLoadingList = true
    errorMessage = nil

    let task = Task { @MainActor [weak self] in
      guard let self else { return }
      defer {
        if gen == self.loadGeneration {
          self.isLoadingList = false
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
        async let batchesReq = self.api.listImportBatches(spaceID: targetSpaceID, limit: 30, offset: 0, credentials: creds)
        async let profilesReq: [ImportMappingProfileDTO]? = self.executeAuxiliary(credentials: creds) {
          try await self.api.listImportMappings(spaceID: targetSpaceID, credentials: creds)
        }

        let batchRes = try await batchesReq
        let profiles = (await profilesReq) ?? self.mappingProfiles

        guard !Task.isCancelled,
              gen == self.loadGeneration,
              self.authStore.isCurrentScope(frozenScope),
              self.authStore.activeSession?.activeSpaceID == targetSpaceID,
              batchRes.spaceID == targetSpaceID
        else {
          return
        }
        self.batches = batchRes.batches
        self.mappingProfiles = profiles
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

    activeListTask = task
    await task.value
  }

  public func loadBatchDetail(batchID: String, disposition: ImportRecordDisposition? = nil) async {
    guard let session = authStore.activeSession, let space = session.activeSpace else {
      selectedBatch = nil
      selectedBatchRecords = []
      recordsTotalCount = 0
      loadedDetailBatchID = nil
      detailLoadFailed = false
      detailErrorMessage = nil
      return
    }
    let frozenScope = session.scope
    let targetSpaceID = space.id
    let listGen = loadGeneration

    // P0-1: Synchronously wipe previous batch detail & rows BEFORE the first `await` so a failed/timed-out
    // switch to batch B can NEVER leave batch A's records visible or allow committing batch B.
    detailLoadGeneration &+= 1
    let detailGen = detailLoadGeneration
    activeDetailTask?.cancel()
    selectedBatch = nil
    selectedBatchRecords = []
    recordsTotalCount = 0
    loadedDetailBatchID = nil
    detailLoadFailed = false
    detailErrorMessage = nil
    dispositionFilter = disposition
    isLoadingBatchDetail = true
    errorMessage = nil

    let task = Task { @MainActor [weak self] in
      guard let self else { return }
      defer {
        if detailGen == self.detailLoadGeneration {
          self.isLoadingBatchDetail = false
        }
      }

      let creds: LedgerAPIClient.RequestCredentials
      do {
        creds = try await self.authStore.resolveActiveCredentials(forFrozenScope: frozenScope)
      } catch {
        if !Task.isCancelled,
           detailGen == self.detailLoadGeneration,
           self.authStore.isCurrentScope(frozenScope),
           self.authStore.activeSession?.activeSpaceID == targetSpaceID {
          self.detailLoadFailed = true
          self.detailErrorMessage = error.localizedDescription
        }
        return
      }
      guard !Task.isCancelled,
            detailGen == self.detailLoadGeneration,
            listGen == self.loadGeneration,
            self.authStore.isCurrentScope(frozenScope),
            self.authStore.activeSession?.activeSpaceID == targetSpaceID
      else {
        return
      }

      do {
        async let batchReq = self.api.fetchImportBatch(spaceID: targetSpaceID, batchID: batchID, credentials: creds)
        async let recordsReq = self.api.fetchImportBatchRecords(
          spaceID: targetSpaceID,
          batchID: batchID,
          disposition: disposition,
          limit: 50,
          offset: 0,
          credentials: creds
        )
        let batch = try await batchReq
        let records = try await recordsReq
        guard !Task.isCancelled,
              detailGen == self.detailLoadGeneration,
              listGen == self.loadGeneration,
              self.authStore.isCurrentScope(frozenScope),
              self.authStore.activeSession?.activeSpaceID == targetSpaceID,
              batch.spaceID == targetSpaceID,
              batch.id == batchID
        else {
          return
        }
        self.selectedBatch = batch
        self.selectedBatchRecords = records.sourceRecords
        self.recordsTotalCount = records.totalCount
        self.loadedDetailBatchID = batchID
        self.detailLoadFailed = false
        self.detailErrorMessage = nil
      } catch let error as LedgerAPIError {
        guard !Task.isCancelled, detailGen == self.detailLoadGeneration else { return }
        if error.isSessionInvalidated {
          await self.authStore.handlePassiveSessionInvalidation(for: creds, error: error)
        } else if self.authStore.isCurrentScope(frozenScope),
                  self.authStore.activeSession?.activeSpaceID == targetSpaceID {
          self.selectedBatch = nil
          self.selectedBatchRecords = []
          self.recordsTotalCount = 0
          self.loadedDetailBatchID = nil
          self.detailLoadFailed = true
          self.detailErrorMessage = error.localizedDescription
          self.errorMessage = error.localizedDescription
        }
      } catch is CancellationError {
        return
      } catch {
        guard !Task.isCancelled, detailGen == self.detailLoadGeneration else { return }
        if self.authStore.isCurrentScope(frozenScope),
           self.authStore.activeSession?.activeSpaceID == targetSpaceID {
          self.selectedBatch = nil
          self.selectedBatchRecords = []
          self.recordsTotalCount = 0
          self.loadedDetailBatchID = nil
          self.detailLoadFailed = true
          self.detailErrorMessage = error.localizedDescription
          self.errorMessage = error.localizedDescription
        }
      }
    }

    activeDetailTask = task
    await task.value
  }

  /// Uploads an offline-parsed draft batch (`POST /import-batches` → `PUT /original` → `POST /chunks`).
  /// Never calls `commit` automatically! Returns the created draft batch for human review & confirmation.
  public func uploadDraftPlan(
    plan: StatementDraftPlanDTO,
    originalData: Data,
    saveWalletMapping: (platform: String, sourceAccountID: String, config: WalletMappingConfigPayload)?,
    boundScope: SessionScope,
    boundSpaceID: String
  ) async -> ImportBatchDTO? {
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

    isUploadingDraft = true
    uploadProgressMessage = "正在创建草稿批次…"
    errorMessage = nil
    defer {
      isUploadingDraft = false
      uploadProgressMessage = nil
    }

    do {
      if let saveWalletMapping {
        _ = await executeAuxiliary(credentials: creds) {
          try await self.api.upsertWalletImportMapping(
            spaceID: boundSpaceID,
            sourcePlatform: saveWalletMapping.platform,
            sourceAccountID: saveWalletMapping.sourceAccountID,
            mapping: saveWalletMapping.config,
            credentials: creds
          )
        }
        guard !Task.isCancelled,
              authStore.isCurrentScope(boundScope),
              authStore.activeSession?.activeSpaceID == boundSpaceID
        else {
          return nil
        }
      }

      let created = try await api.createImportBatch(
        spaceID: boundSpaceID,
        metadataJSON: plan.metadataJSON,
        idempotencyKey: plan.idempotencyKey,
        credentials: creds
      )
      guard !Task.isCancelled,
            authStore.isCurrentScope(boundScope),
            authStore.activeSession?.activeSpaceID == boundSpaceID
      else {
        return nil
      }

      if created.status == .committed {
        await loadList()
        await loadBatchDetail(batchID: created.id)
        return created
      }
      if created.status == .rolledBack {
        errorMessage = "原批次已撤销，无法重复上传。"
        return nil
      }

      uploadProgressMessage = "正在上传账单原件（SHA-256 校验）…"
      try await api.uploadImportOriginal(
        spaceID: boundSpaceID,
        batchID: created.id,
        data: originalData,
        credentials: creds
      )

      for (idx, chunkBody) in plan.bodies.enumerated() {
        guard !Task.isCancelled,
              authStore.isCurrentScope(boundScope),
              authStore.activeSession?.activeSpaceID == boundSpaceID
        else {
          return nil
        }
        uploadProgressMessage = "正在上传解析分片 \(idx + 1) / \(plan.bodies.count)…"
        _ = try await api.uploadImportChunk(
          spaceID: boundSpaceID,
          batchID: created.id,
          chunkJSON: chunkBody,
          credentials: creds
        )
      }

      guard !Task.isCancelled,
            authStore.isCurrentScope(boundScope),
            authStore.activeSession?.activeSpaceID == boundSpaceID
      else {
        return nil
      }

      clearPendingIncomingFile()
      await loadList()
      await loadBatchDetail(batchID: created.id)
      return selectedBatch ?? created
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

  /// Human-confirmed formal commit (`POST /import-batches/:id/commit` in batches of 250 until `.committed`).
  /// Must ONLY be called after the user explicitly confirms in UI dialog AND batch detail is freshly loaded (P0-1).
  @discardableResult
  public func commitBatch(
    batchID: String,
    boundScope: SessionScope,
    boundSpaceID: String
  ) async -> ImportBatchDTO? {
    guard isDetailLoaded(for: batchID, scope: boundScope, spaceID: boundSpaceID) else {
      if authStore.isCurrentScope(boundScope),
         authStore.activeSession?.activeSpaceID == boundSpaceID {
        errorMessage = "当前批次详情尚未成功加载，请重试加载核对后再确认正式入账。"
      }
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

    isCommittingOrRollingBack = true
    errorMessage = nil
    defer {
      isCommittingOrRollingBack = false
      commitProgress = nil
    }

    do {
      var latest: ImportBatchDTO?
      for _ in 0..<250 {
        guard !Task.isCancelled,
              authStore.isCurrentScope(boundScope),
              authStore.activeSession?.activeSpaceID == boundSpaceID
        else {
          return nil
        }
        let updated = try await api.commitImportBatch(
          spaceID: boundSpaceID,
          batchID: batchID,
          batchSize: 250,
          credentials: creds
        )
        guard !Task.isCancelled,
              authStore.isCurrentScope(boundScope),
              authStore.activeSession?.activeSpaceID == boundSpaceID
        else {
          return nil
        }
        latest = updated
        selectedBatch = updated
        commitProgress = ImportCommitProgress(processed: updated.processedCount, total: updated.rowCount)
        if updated.status == .committed {
          break
        }
        if updated.status != .committing {
          break
        }
      }
      await loadList()
      await loadBatchDetail(batchID: batchID, disposition: dispositionFilter)
      await onDataMutated?()
      return latest
    } catch let error as LedgerAPIError {
      guard !Task.isCancelled else { return nil }
      if error.isSessionInvalidated {
        await authStore.handlePassiveSessionInvalidation(for: creds, error: error)
      } else if authStore.isCurrentScope(boundScope),
                authStore.activeSession?.activeSpaceID == boundSpaceID {
        errorMessage = error.localizedDescription
        await loadBatchDetail(batchID: batchID, disposition: dispositionFilter)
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

  /// Rolls back an uncommitted draft batch (`draft` or `rolling_back` only).
  @discardableResult
  public func rollbackBatch(
    batchID: String,
    boundScope: SessionScope,
    boundSpaceID: String
  ) async -> ImportBatchDTO? {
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

    isCommittingOrRollingBack = true
    errorMessage = nil
    defer {
      isCommittingOrRollingBack = false
      commitProgress = nil
    }

    do {
      var latest: ImportBatchDTO?
      for _ in 0..<500 {
        guard !Task.isCancelled,
              authStore.isCurrentScope(boundScope),
              authStore.activeSession?.activeSpaceID == boundSpaceID
        else {
          return nil
        }
        let updated = try await api.rollbackImportBatch(
          spaceID: boundSpaceID,
          batchID: batchID,
          batchSize: 100,
          credentials: creds
        )
        guard !Task.isCancelled,
              authStore.isCurrentScope(boundScope),
              authStore.activeSession?.activeSpaceID == boundSpaceID
        else {
          return nil
        }
        latest = updated
        selectedBatch = updated
        if updated.status == .rolledBack || updated.status != .rollingBack {
          break
        }
      }
      await loadList()
      await loadBatchDetail(batchID: batchID, disposition: dispositionFilter)
      return latest
    } catch let error as LedgerAPIError {
      guard !Task.isCancelled else { return nil }
      if error.isSessionInvalidated {
        await authStore.handlePassiveSessionInvalidation(for: creds, error: error)
      } else if authStore.isCurrentScope(boundScope),
                authStore.activeSession?.activeSpaceID == boundSpaceID {
        errorMessage = error.localizedDescription
        await loadBatchDetail(batchID: batchID, disposition: dispositionFilter)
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

  /// Downloads batch original bytes into `QuickLookTempStore` with synchronous cancellation,
  /// generation-gated writes, and post-write visibility/lock/scope verification (P1-2).
  public func prepareOriginalQuickLookURL(
    for batch: ImportBatchDTO,
    boundScope: SessionScope,
    boundSpaceID: String,
    isCallerActive: @escaping @MainActor () -> Bool = { true }
  ) async -> URL? {
    guard isCallerActive(),
          authStore.isCurrentScope(boundScope),
          authStore.activeSession?.activeSpaceID == boundSpaceID,
          !authStore.shouldObscureContent
    else {
      return nil
    }

    activeOriginalDownloadTask?.cancel()
    let previewGen = authStore.quickLookStore.beginPreviewGenerationSynchronously()

    let task = Task<URL?, Never> { @MainActor [weak self] in
      guard let self else { return nil }
      let creds: LedgerAPIClient.RequestCredentials
      do {
        creds = try await self.authStore.resolveActiveCredentials(forFrozenScope: boundScope)
      } catch {
        return nil
      }
      guard !Task.isCancelled,
            isCallerActive(),
            !self.authStore.shouldObscureContent,
            self.authStore.isCurrentScope(boundScope),
            self.authStore.activeSession?.activeSpaceID == boundSpaceID,
            self.authStore.quickLookStore.activePreviewGenerationSynchronously() == previewGen
      else {
        return nil
      }

      do {
        let bytes = try await self.api.downloadImportOriginal(
          spaceID: boundSpaceID,
          batchID: batch.id,
          credentials: creds
        )
        guard !Task.isCancelled,
              isCallerActive(),
              !self.authStore.shouldObscureContent,
              self.authStore.isCurrentScope(boundScope),
              self.authStore.activeSession?.activeSpaceID == boundSpaceID,
              self.authStore.quickLookStore.activePreviewGenerationSynchronously() == previewGen
        else {
          return nil
        }
        let writtenURL = try await self.authStore.quickLookStore.writePreviewFile(
          data: bytes,
          attachmentID: "batch-\(batch.id)",
          filename: batch.filename,
          sessionGen: boundScope.sessionGen,
          previewGeneration: previewGen
        )
        // P1-2 post-write barrier: if view disappeared, locked, or switched while writing, delete immediately!
        guard !Task.isCancelled,
              isCallerActive(),
              !self.authStore.shouldObscureContent,
              self.authStore.isCurrentScope(boundScope),
              self.authStore.activeSession?.activeSpaceID == boundSpaceID,
              self.authStore.quickLookStore.activePreviewGenerationSynchronously() == previewGen
        else {
          try? FileManager.default.removeItem(at: writtenURL)
          self.authStore.quickLookStore.invalidateAndClearSynchronously()
          return nil
        }
        return writtenURL
      } catch QuickLookTempStoreError.stalePreviewGeneration {
        return nil
      } catch let error as LedgerAPIError {
        guard !Task.isCancelled else { return nil }
        if error.isSessionInvalidated {
          await self.authStore.handlePassiveSessionInvalidation(for: creds, error: error)
        } else if isCallerActive(),
                  self.authStore.isCurrentScope(boundScope),
                  self.authStore.activeSession?.activeSpaceID == boundSpaceID {
          self.errorMessage = error.localizedDescription
        }
        return nil
      } catch is CancellationError {
        return nil
      } catch {
        if isCallerActive(),
           self.authStore.isCurrentScope(boundScope),
           self.authStore.activeSession?.activeSpaceID == boundSpaceID {
          self.errorMessage = error.localizedDescription
        }
        return nil
      }
    }

    activeOriginalDownloadTask = task
    let result = await task.value
    if activeOriginalDownloadTask == task {
      activeOriginalDownloadTask = nil
    }
    return result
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
