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
/// sheet presentation, toast feedback, and cross-platform navigation actions.
@MainActor
@Observable
public final class LedgerAppModel {
  public let authStore: AuthSessionStore
  public let outboxCoordinator: OutboxCoordinator
  public let overviewStore: OverviewStore

  public var isQuickRecordPresented: Bool = false
  public var quickRecordInitialKind: QuickRecordKind = .expense
  public var isOutboxSheetPresented: Bool = false
  public var selectedMacSection: AppNavigationSection = .overview
  public var searchFocusTrigger: Int = 0
  public var toastMessage: String?

  private var toastTask: Task<Void, Never>?

  public init(
    authStore: AuthSessionStore = AuthSessionStore()
  ) {
    self.authStore = authStore
    self.outboxCoordinator = OutboxCoordinator(authStore: authStore)
    self.overviewStore = OverviewStore(authStore: authStore)

    self.authStore.onSessionChanged = { [weak self] session in
      guard let self else { return }
      Task { @MainActor in
        if session == nil {
          self.overviewStore.resetInMemoryState()
          await self.outboxCoordinator.syncWithActiveSession()
          self.isQuickRecordPresented = false
          self.isOutboxSheetPresented = false
        } else {
          await self.outboxCoordinator.syncWithActiveSession()
          await self.overviewStore.loadForActiveSpace(forceRefresh: true)
        }
      }
    }

    self.outboxCoordinator.onRecordConfirmed = { [weak self] in
      guard let self else { return }
      await self.overviewStore.refresh(includeDictionaries: false)
    }
  }

  public func bootstrap(biometricLockEnabled: Bool = false) async {
    await authStore.restoreSessionOnColdStart(biometricLockEnabled: biometricLockEnabled)
    if authStore.isAuthenticated {
      await authStore.refreshSessionIfNeeded()
      await authStore.refreshMe()
    }
  }

  public func openQuickRecord(kind: QuickRecordKind = .expense) {
    guard authStore.isAuthenticated else { return }
    quickRecordInitialKind = kind
    isQuickRecordPresented = true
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
