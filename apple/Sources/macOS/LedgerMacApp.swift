import AppKit
import SwiftUI

@main
struct LedgerMacApp: App {
  @State private var appModel = LedgerAppModel()

  @AppStorage("appearance.mode") private var appearanceModeRaw: String = AppearanceMode.system.rawValue
  @AppStorage("settings.privacyMaskEnabled") private var privacyMaskEnabled: Bool = PrivacyMaskPolicy.defaultPrivacyMaskEnabled

  private var appearanceMode: AppearanceMode {
    AppearanceMode(rawValue: appearanceModeRaw) ?? .system
  }

  var body: some Scene {
    WindowGroup {
      ZStack(alignment: .bottom) {
        Group {
          if appModel.authStore.isAuthenticated {
            MacSplitShellView(appModel: appModel)
          } else {
            LoginView(authStore: appModel.authStore)
          }
        }

        if let toast = appModel.toastMessage {
          LedgerToastBanner(message: toast)
            .padding(.bottom, 20)
            .transition(.move(edge: .bottom).combined(with: .opacity))
        }

        if appModel.authStore.showPrivacyMask || appModel.authStore.isLockedByBiometrics {
          PrivacyLockOverlay(isBiometricLock: appModel.authStore.isLockedByBiometrics) {
            Task { _ = await appModel.authStore.unlockWithBiometrics() }
          }
        }
      }
      .frame(minWidth: 920, minHeight: 620)
      .animation(.easeInOut(duration: 0.2), value: appModel.toastMessage)
      .preferredColorScheme(appearanceMode.colorScheme)
      .task {
        await appModel.bootstrap()
      }
      .sheet(isPresented: $appModel.isQuickRecordPresented) {
        QuickRecordSheet(appModel: appModel, initialKind: appModel.quickRecordInitialKind)
      }
      .sheet(isPresented: $appModel.isOutboxSheetPresented) {
        OutboxQueueView(appModel: appModel)
      }
      .sheet(item: Binding(
        get: { appModel.authStore.reauthPrompt },
        set: { if $0 == nil { appModel.authStore.cancelReauthPrompt() } }
      )) { _ in
        ReauthSheet(authStore: appModel.authStore)
      }
      .onReceive(NotificationCenter.default.publisher(for: NSApplication.didHideNotification)) { _ in
        appModel.authStore.handleMacHiddenChange(isHidden: true, privacyMaskEnabled: privacyMaskEnabled)
      }
      .onReceive(NotificationCenter.default.publisher(for: NSApplication.didUnhideNotification)) { _ in
        appModel.authStore.handleMacHiddenChange(isHidden: false, privacyMaskEnabled: privacyMaskEnabled)
      }
      .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in
        appModel.authStore.handleMacHiddenChange(isHidden: false, privacyMaskEnabled: privacyMaskEnabled)
        if appModel.authStore.isAuthenticated {
          Task { await appModel.authStore.refreshSessionIfNeeded() }
        }
      }
    }
    .commands {
      LedgerMacCommands(appModel: appModel)
    }

    Settings {
      NavigationStack {
        SettingsView(appModel: appModel)
      }
      .frame(minWidth: 620, minHeight: 540)
      .preferredColorScheme(appearanceMode.colorScheme)
      .sheet(item: Binding(
        get: { appModel.authStore.reauthPrompt },
        set: { if $0 == nil { appModel.authStore.cancelReauthPrompt() } }
      )) { _ in
        ReauthSheet(authStore: appModel.authStore)
      }
    }
  }
}

private struct LedgerMacCommands: Commands {
  @Bindable var appModel: LedgerAppModel

  var body: some Commands {
    CommandGroup(replacing: .newItem) {
      Button("记一笔") {
        appModel.openQuickRecord()
      }
      .keyboardShortcut("n", modifiers: .command)
      .disabled(!appModel.authStore.isAuthenticated)
    }

    CommandMenu("账本") {
      Button("刷新当前视图") {
        Task { await appModel.overviewStore.refresh(includeDictionaries: false) }
      }
      .keyboardShortcut("r", modifiers: .command)
      .disabled(!appModel.authStore.isAuthenticated)

      Button("聚焦搜索") {
        guard !Self.isEditingTextInput() else { return }
        appModel.selectedMacSection = .overview
        appModel.searchFocusTrigger &+= 1
      }
      .keyboardShortcut("f", modifiers: .command)
      .disabled(!appModel.authStore.isAuthenticated)

      Button("切换下一个空间") {
        guard let session = appModel.authStore.activeSession, session.spaces.count > 1 else { return }
        let idx = session.spaces.firstIndex(where: { $0.id == session.activeSpaceID }) ?? 0
        let next = session.spaces[(idx + 1) % session.spaces.count]
        Task { await appModel.authStore.selectSpace(next.id) }
      }
      .keyboardShortcut("s", modifiers: [.command, .shift])
      .disabled(!appModel.authStore.isAuthenticated)

      Divider()

      Button("总览") { appModel.selectedMacSection = .overview }
        .keyboardShortcut("1", modifiers: .command)
        .disabled(!appModel.authStore.isAuthenticated)

      Button("待核对") { appModel.selectedMacSection = .reviewQueue }
        .keyboardShortcut("2", modifiers: .command)
        .disabled(!appModel.authStore.isAuthenticated)

      Button("固定资产") { appModel.selectedMacSection = .fixedAssets }
        .keyboardShortcut("3", modifiers: .command)
        .disabled(!appModel.authStore.isAuthenticated)

      Button("日用消耗品") { appModel.selectedMacSection = .consumables }
        .keyboardShortcut("4", modifiers: .command)
        .disabled(!appModel.authStore.isAuthenticated)

      Button("账单导入") { appModel.selectedMacSection = .imports }
        .keyboardShortcut("5", modifiers: .command)
        .disabled(!appModel.authStore.isAuthenticated)

      Button("月度对账") { appModel.selectedMacSection = .monthly }
        .keyboardShortcut("6", modifiers: .command)
        .disabled(!appModel.authStore.isAuthenticated)
    }
  }

  /// Input focus guard (DESIGN_SYSTEM.md §3.5): checks whether an NSTextView field editor holds focus.
  @MainActor
  private static func isEditingTextInput() -> Bool {
    guard let responder = NSApp.keyWindow?.firstResponder else { return false }
    return responder is NSTextView
  }
}
