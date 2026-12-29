import Foundation
import Observation
import SwiftUI

public enum AppNavigationSection: String, CaseIterable, Identifiable, Hashable, Sendable {
  case overview
  case reviewQueue
  case fixedAssets
  case consumables
  case imports
  case monthly
  case reimbursements
  case settings

  public var id: String { rawValue }

  public var title: String {
    switch self {
    case .overview: return "总览"
    case .reviewQueue: return "待核对"
    case .fixedAssets: return "固定资产"
    case .consumables: return "日用消耗品"
    case .imports: return "账单导入"
    case .monthly: return "月度对账"
    case .reimbursements: return "报销"
    case .settings: return "设置"
    }
  }

  public var iconName: String {
    switch self {
    case .overview: return "chart.bar.xaxis"
    case .reviewQueue: return "checklist.checked"
    case .fixedAssets: return "laptopcomputer"
    case .consumables: return "shippingbox"
    case .imports: return "tray.and.arrow.down"
    case .monthly: return "calendar.badge.checkmark"
    case .reimbursements: return "doc.text.magnifyingglass"
    case .settings: return "gearshape"
    }
  }
}

/// Unified root application container wiring `AuthSessionStore`, `OutboxCoordinator`, `OverviewStore`,
/// and all 6 PR-3B feature stores with synchronous space-change & logout teardown hooks,
/// global modal dismissal, incoming statement file routing, and cross-platform navigation actions.
@MainActor
@Observable
public final class LedgerAppModel {
  public let authStore: AuthSessionStore
  public let outboxCoordinator: OutboxCoordinator
  public let overviewStore: OverviewStore
  public let reviewQueueStore: ReviewQueueStore
  public let importStore: ImportStore
  public let fixedAssetsStore: FixedAssetsStore
  public let consumablesStore: ConsumablesStore
  public let monthlyStore: MonthlyStore
  public let reimbursementsStore: ReimbursementsStore

  public var isQuickRecordPresented: Bool = false
  public var quickRecordInitialKind: QuickRecordKind = .expense
  public var isOutboxSheetPresented: Bool = false
  public var isStatementUploadPresented: Bool = false
  public var selectedMacSection: AppNavigationSection = .overview
  public var searchFocusTrigger: Int = 0
  /// Monotonically incremented on logout, space switch, or privacy lock so nested sheets dismiss immediately.
  public private(set) var modalResetGeneration: UInt64 = 0
  public var toastMessage: String?

  private var toastTask: Task<Void, Never>?
  private var sessionSyncTask: Task<Void, Never>?
  private var spaceChangedHookID: UUID?
  private var lastSyncedSpaceID: String?

  public init(
    authStore: AuthSessionStore = AuthSessionStore()
  ) {
    self.authStore = authStore
    self.outboxCoordinator = OutboxCoordinator(authStore: authStore)
    self.overviewStore = OverviewStore(authStore: authStore)
    self.reviewQueueStore = ReviewQueueStore(authStore: authStore)
    self.importStore = ImportStore(authStore: authStore)
    self.fixedAssetsStore = FixedAssetsStore(authStore: authStore)
    self.consumablesStore = ConsumablesStore(authStore: authStore)
    self.monthlyStore = MonthlyStore(authStore: authStore)
    self.reimbursementsStore = ReimbursementsStore(authStore: authStore)

    // Synchronous teardown BEFORE any `await` whenever `activeSpaceID` changes (A -> B or A -> nil).
    // Preserves partitioned consumable pending idempotency keys across space switches (P1-3).
    self.spaceChangedHookID = self.authStore.registerActiveSpaceChangedHook { [weak self] newSpaceID in
      guard let self else { return }
      self.resetAllFeatureStoresAndModalsSynchronously(clearPendingIdempotencyKeys: false)
      self.lastSyncedSpaceID = newSpaceID
    }

    self.authStore.onSessionChanged = { [weak self] session in
      guard let self else { return }
      self.sessionSyncTask?.cancel()
      if session == nil {
        self.lastSyncedSpaceID = nil
        self.resetAllFeatureStoresAndModalsSynchronously(clearPendingIdempotencyKeys: true)
        self.sessionSyncTask = Task { @MainActor [weak self] in
          await self?.outboxCoordinator.syncWithActiveSession()
        }
      } else {
        let nextSpaceID = session?.activeSpaceID
        if session?.activeSpace == nil || (self.lastSyncedSpaceID != nil && self.lastSyncedSpaceID != nextSpaceID) {
          self.resetAllFeatureStoresAndModalsSynchronously(clearPendingIdempotencyKeys: false)
        }
        self.lastSyncedSpaceID = nextSpaceID
        self.sessionSyncTask = Task { @MainActor [weak self] in
          guard let self, !Task.isCancelled else { return }
          await self.outboxCoordinator.syncWithActiveSession()
          guard !Task.isCancelled else { return }
          await self.overviewStore.loadForActiveSpace(forceRefresh: true)
        }
      }
    }

    // Keep Overview KPIs & live Review Queue badge synced after mutations in any module.
    let refreshOverviewClosure: @MainActor () async -> Void = { [weak self] in
      guard let self else { return }
      await self.overviewStore.refresh(includeDictionaries: false)
    }
    self.outboxCoordinator.onRecordConfirmed = refreshOverviewClosure
    self.reviewQueueStore.onDataMutated = refreshOverviewClosure
    self.importStore.onDataMutated = { [weak self] in
      guard let self else { return }
      await self.overviewStore.refresh(includeDictionaries: false)
      await self.reviewQueueStore.refresh()
    }
    self.fixedAssetsStore.onDataMutated = refreshOverviewClosure
    self.consumablesStore.onDataMutated = { [weak self] in
      guard let self else { return }
      await self.overviewStore.refresh(includeDictionaries: true)
    }
    self.reimbursementsStore.onDataMutated = { [weak self] in
      guard let self else { return }
      await self.overviewStore.refresh(includeDictionaries: false)
      await self.reviewQueueStore.refresh()
    }
    self.reviewQueueStore.onQueueUpdated = { [weak self] latestCount in
      guard let self else { return }
      self.overviewStore.updateReviewCount(latestCount)
    }
  }

  public var liveReviewBadgeCount: Int {
    if let queue = reviewQueueStore.queue,
       queue.spaceID == authStore.activeSession?.activeSpaceID {
      return queue.totalCount
    }
    return overviewStore.reviewBadgeCount
  }

  /// Synchronous teardown called on logout, space switch, and privacy lock (P0-4 + P1-2 + P1-3).
  public func resetAllFeatureStoresAndModalsSynchronously(clearPendingIdempotencyKeys: Bool = true) {
    modalResetGeneration &+= 1
    clearToast()
    isQuickRecordPresented = false
    isOutboxSheetPresented = false
    isStatementUploadPresented = false
    overviewStore.resetInMemoryState(resetFilters: true)
    reviewQueueStore.resetInMemoryState()
    importStore.resetInMemoryState()
    fixedAssetsStore.resetInMemoryState()
    consumablesStore.resetInMemoryState(clearPendingKeys: clearPendingIdempotencyKeys)
    monthlyStore.resetInMemoryState()
    reimbursementsStore.resetInMemoryState()
    authStore.quickLookStore.invalidateAndClearSynchronously()
  }

  /// Dismisses active sensitive sheets, clears transient toast, cancels downloads & wipes QuickLook when privacy mask or lock activates.
  public func handlePrivacyObscured() {
    modalResetGeneration &+= 1
    clearToast()
    isStatementUploadPresented = false
    importStore.clearPendingIncomingFile()
    importStore.cancelOriginalDownloadAndInvalidateQuickLook()
    authStore.quickLookStore.invalidateAndClearSynchronously()
  }

  public func bootstrap(biometricLockEnabled: Bool = false) async {
    await authStore.restoreSessionOnColdStart(biometricLockEnabled: biometricLockEnabled)
    if authStore.isAuthenticated {
      await authStore.refreshSessionIfNeeded()
      await authStore.refreshMe()
    }
    await sessionSyncTask?.value
  }

  public func openQuickRecord(kind: QuickRecordKind = .expense) {
    guard authStore.isAuthenticated, !authStore.shouldObscureContent else { return }
    quickRecordInitialKind = kind
    isQuickRecordPresented = true
  }

  /// Handles `.onOpenURL` and macOS window-level drag-and-drop for `.csv` / `.xlsx` / `.zip` statements.
  /// Strictly requires an authenticated, unlocked session with an active space (explicitly binds context!).
  @discardableResult
  public func handleIncomingStatementURL(_ url: URL) -> Bool {
    guard let context = importStore.makeCurrentImportContext() else {
      showToast("请先登录并解锁后再导入账单文件。")
      return false
    }
    let accessed = url.startAccessingSecurityScopedResource()
    defer {
      if accessed { url.stopAccessingSecurityScopedResource() }
    }
    do {
      let data = try BoundedFileReader.readData(at: url, maxBytes: IncomingStatementFile.maxSizeBytes)
      let file = IncomingStatementFile(filename: url.lastPathComponent, data: data, receivedAt: authStore.clock())
      guard importStore.acceptIncomingFile(file, context: context) else {
        if let err = importStore.errorMessage {
          showToast(err, forScope: context.expectedScope, spaceID: context.spaceID)
        }
        return false
      }
      selectedMacSection = .imports
      isStatementUploadPresented = true
      return true
    } catch {
      showToast("无法读取账单文件：\(error.localizedDescription)", forScope: context.expectedScope, spaceID: context.spaceID)
      return false
    }
  }

  public func refreshActiveSection(_ section: AppNavigationSection? = nil) async {
    let target = section ?? selectedMacSection
    switch target {
    case .overview:
      await overviewStore.refresh(includeDictionaries: false)
    case .reviewQueue:
      await reviewQueueStore.refresh()
    case .fixedAssets:
      await fixedAssetsStore.refresh()
    case .consumables:
      await consumablesStore.refresh()
    case .imports:
      await importStore.loadList()
    case .monthly:
      await monthlyStore.loadCurrentMonth()
    case .reimbursements:
      await reimbursementsStore.refresh()
    case .settings:
      await authStore.refreshMe()
      await authStore.loadActiveSessions()
    }
  }

  public func clearToast() {
    toastTask?.cancel()
    toastTask = nil
    toastMessage = nil
  }

  /// Scoped toast for post-`await` async mutations: silently drops the toast if cancelled,
  /// privacy-obscured, logged out, or switched to another account/space (P0-4).
  public func showToast(
    _ message: String,
    forScope expectedScope: SessionScope,
    spaceID expectedSpaceID: String
  ) {
    guard !Task.isCancelled,
          authStore.isCurrentScope(expectedScope),
          authStore.activeSession?.activeSpaceID == expectedSpaceID,
          !authStore.shouldObscureContent
    else {
      return
    }
    showToast(message)
  }

  public func showToast(_ message: String) {
    toastTask?.cancel()
    toastMessage = message
    toastTask = Task { @MainActor [weak self] in
      try? await Task.sleep(for: .seconds(2.8))
      guard !Task.isCancelled else { return }
      self?.toastMessage = nil
    }
  }
}
