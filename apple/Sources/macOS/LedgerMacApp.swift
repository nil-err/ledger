import AppKit
import SwiftUI

@main
struct LedgerMacApp: App {
  @State private var appModel = LedgerAppModel()
  @StateObject private var updaterController = SparkleUpdaterController()

  @AppStorage("appearance.mode") private var appearanceModeRaw: String = AppearanceMode.system.rawValue
  @AppStorage("settings.privacyMaskEnabled") private var privacyMaskEnabled: Bool = PrivacyMaskPolicy.defaultPrivacyMaskEnabled
  @AppStorage("security.biometricLockEnabled") private var biometricLockEnabled: Bool = false
  @AppStorage("security.biometricLockTimeout") private var biometricLockTimeoutRaw: Int = BiometricLockTimeout.oneMinute.rawValue

  private var appearanceMode: AppearanceMode {
    AppearanceMode(rawValue: appearanceModeRaw) ?? .system
  }

  private var biometricTimeout: BiometricLockTimeout {
    BiometricLockTimeout(rawValue: biometricLockTimeoutRaw) ?? .oneMinute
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
      }
      .frame(minWidth: 920, minHeight: 620)
      .ledgerPrivacyProtected(authStore: appModel.authStore)
      .animation(.easeInOut(duration: 0.2), value: appModel.toastMessage)
      .preferredColorScheme(appearanceMode.colorScheme)
      .task {
        // P1-5: Cold-start locks BEFORE showing data when biometric lock is enabled.
        await appModel.bootstrap(biometricLockEnabled: biometricLockEnabled)
      }
      .onAppear {
        appModel.authStore.activeReauthHost = .mainWindow
      }
      .onOpenURL { url in
        _ = appModel.handleIncomingStatementURL(url)
      }
      .onChange(of: appModel.authStore.shouldObscureContent) { _, obscured in
        if obscured {
          appModel.handlePrivacyObscured()
        }
      }
      .sheet(isPresented: $appModel.isQuickRecordPresented) {
        QuickRecordSheet(appModel: appModel, initialKind: appModel.quickRecordInitialKind)
          .ledgerPrivacyProtected(authStore: appModel.authStore)
          .preferredColorScheme(appearanceMode.colorScheme)
      }
      .sheet(isPresented: $appModel.isOutboxSheetPresented) {
        OutboxQueueView(appModel: appModel)
          .ledgerPrivacyProtected(authStore: appModel.authStore)
          .preferredColorScheme(appearanceMode.colorScheme)
      }
      .sheet(isPresented: $appModel.isStatementUploadPresented) {
        StatementUploadSheet(appModel: appModel)
          .ledgerPrivacyProtected(authStore: appModel.authStore)
          .preferredColorScheme(appearanceMode.colorScheme)
      }
      // P1-6: Single active Reauth host — mainWindow ONLY binds prompts targeted to `.mainWindow`.
      .sheet(item: reauthBinding(for: .mainWindow)) { prompt in
        ReauthSheet(authStore: appModel.authStore, promptID: prompt.id)
          .ledgerPrivacyProtected(authStore: appModel.authStore)
          .preferredColorScheme(appearanceMode.colorScheme)
      }
      // P1-5: Global macOS hide/unhide + screen sleep/session lock timers (never masks unfocused visible windows).
      .onReceive(NotificationCenter.default.publisher(for: NSApplication.didHideNotification)) { _ in
        appModel.authStore.handleMacHiddenChange(
          isHidden: true,
          privacyMaskEnabled: privacyMaskEnabled,
          biometricLockEnabled: biometricLockEnabled,
          biometricTimeout: biometricTimeout
        )
        if privacyMaskEnabled {
          appModel.handlePrivacyObscured()
        }
      }
      .onReceive(NotificationCenter.default.publisher(for: NSApplication.didUnhideNotification)) { _ in
        appModel.authStore.handleMacHiddenChange(
          isHidden: false,
          privacyMaskEnabled: privacyMaskEnabled,
          biometricLockEnabled: biometricLockEnabled,
          biometricTimeout: biometricTimeout
        )
      }
      .onReceive(NSWorkspace.shared.notificationCenter.publisher(for: NSWorkspace.screensDidSleepNotification)) { _ in
        appModel.authStore.handleMacScreenOrSessionLocked()
        appModel.handlePrivacyObscured()
      }
      .onReceive(NSWorkspace.shared.notificationCenter.publisher(for: NSWorkspace.sessionDidResignActiveNotification)) { _ in
        appModel.authStore.handleMacScreenOrSessionLocked()
        appModel.handlePrivacyObscured()
      }
      .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in
        appModel.authStore.handleMacBecameActive(
          privacyMaskEnabled: privacyMaskEnabled,
          biometricLockEnabled: biometricLockEnabled,
          biometricTimeout: biometricTimeout
        )
        if appModel.authStore.isAuthenticated {
          Task { await appModel.authStore.refreshSessionIfNeeded() }
        }
      }
    }
    .commands {
      LedgerMacCommands(appModel: appModel, updaterController: updaterController)
    }

    Settings {
      NavigationStack {
        SettingsView(appModel: appModel)
      }
      .frame(minWidth: 620, minHeight: 540)
      .ledgerPrivacyProtected(authStore: appModel.authStore)
      .preferredColorScheme(appearanceMode.colorScheme)
      .onAppear {
        appModel.authStore.activeReauthHost = .settingsWindow
      }
      .onDisappear {
        // P1-6: If Settings window closes while owning a Reauth prompt, cancel that exact prompt and return host to mainWindow.
        if let prompt = appModel.authStore.reauthPrompt, prompt.host == .settingsWindow {
          appModel.authStore.cancelReauthPrompt(promptID: prompt.id)
        }
        appModel.authStore.activeReauthHost = .mainWindow
      }
      // P1-6: Settings scene ONLY presents prompts targeted to `.settingsWindow` — zero dual-host contention!
      .sheet(item: reauthBinding(for: .settingsWindow)) { prompt in
        ReauthSheet(authStore: appModel.authStore, promptID: prompt.id)
          .ledgerPrivacyProtected(authStore: appModel.authStore)
          .preferredColorScheme(appearanceMode.colorScheme)
      }
    }
  }

  private func reauthBinding(for host: ReauthHost) -> Binding<ReauthPromptState?> {
    Binding(
      get: {
        guard let prompt = appModel.authStore.reauthPrompt, prompt.host == host else {
          return nil
        }
        return prompt
      },
      set: { next in
        if next == nil,
           let prompt = appModel.authStore.reauthPrompt,
           prompt.host == host {
          appModel.authStore.cancelReauthPrompt(promptID: prompt.id)
        }
      }
    )
  }
}

private struct LedgerMacCommands: Commands {
  @Bindable var appModel: LedgerAppModel
  @ObservedObject var updaterController: SparkleUpdaterController

  private var isShortcutAllowed: Bool {
    appModel.authStore.isAuthenticated && !appModel.authStore.shouldObscureContent
  }

  var body: some Commands {
    CommandGroup(after: .appInfo) {
      Button("检查更新…") {
        updaterController.checkForUpdates()
      }
      .disabled(!updaterController.canCheckForUpdates)
    }

    CommandGroup(replacing: .newItem) {
      Button("记一笔") {
        guard !Self.isEditingTextInput() else { return }
        appModel.openQuickRecord()
      }
      .keyboardShortcut("n", modifiers: .command)
      .disabled(!isShortcutAllowed)
    }

    CommandMenu("账本") {
      Button("刷新当前视图") {
        guard !Self.isEditingTextInput() else { return }
        Task { await appModel.refreshActiveSection() }
      }
      .keyboardShortcut("r", modifiers: .command)
      .disabled(!isShortcutAllowed)

      Button("聚焦搜索") {
        guard !Self.isEditingTextInput() else { return }
        let searchableSections: Set<AppNavigationSection> = [
          .overview, .fixedAssets, .consumables, .reimbursements,
        ]
        if !searchableSections.contains(appModel.selectedMacSection) {
          appModel.selectedMacSection = .overview
        }
        appModel.searchFocusTrigger &+= 1
      }
      .keyboardShortcut("f", modifiers: .command)
      .disabled(!isShortcutAllowed)

      Button("切换下一个空间") {
        guard !Self.isEditingTextInput() else { return }
        guard let session = appModel.authStore.activeSession, session.spaces.count > 1 else { return }
        let idx = session.spaces.firstIndex(where: { $0.id == session.activeSpaceID }) ?? 0
        let next = session.spaces[(idx + 1) % session.spaces.count]
        Task { await appModel.authStore.selectSpace(next.id) }
      }
      .keyboardShortcut("s", modifiers: [.command, .shift])
      .disabled(!isShortcutAllowed)

      Divider()

      Button("总览") {
        guard !Self.isEditingTextInput() else { return }
        appModel.selectedMacSection = .overview
      }
      .keyboardShortcut("1", modifiers: .command)
      .disabled(!isShortcutAllowed)

      Button("待核对") {
        guard !Self.isEditingTextInput() else { return }
        appModel.selectedMacSection = .reviewQueue
      }
      .keyboardShortcut("2", modifiers: .command)
      .disabled(!isShortcutAllowed)

      Button("固定资产") {
        guard !Self.isEditingTextInput() else { return }
        appModel.selectedMacSection = .fixedAssets
      }
      .keyboardShortcut("3", modifiers: .command)
      .disabled(!isShortcutAllowed)

      Button("日用消耗品") {
        guard !Self.isEditingTextInput() else { return }
        appModel.selectedMacSection = .consumables
      }
      .keyboardShortcut("4", modifiers: .command)
      .disabled(!isShortcutAllowed)

      Button("账单导入") {
        guard !Self.isEditingTextInput() else { return }
        appModel.selectedMacSection = .imports
      }
      .keyboardShortcut("5", modifiers: .command)
      .disabled(!isShortcutAllowed)

      Button("月度对账") {
        guard !Self.isEditingTextInput() else { return }
        appModel.selectedMacSection = .monthly
      }
      .keyboardShortcut("6", modifiers: .command)
      .disabled(!isShortcutAllowed)

      Button("报销管理") {
        guard !Self.isEditingTextInput() else { return }
        appModel.selectedMacSection = .reimbursements
      }
      .keyboardShortcut("7", modifiers: .command)
      .disabled(!isShortcutAllowed)
    }
  }

  /// Real-time text-focus guard (DESIGN_SYSTEM.md §3.5): never steals shortcuts while an NSTextView field editor holds focus.
  @MainActor
  private static func isEditingTextInput() -> Bool {
    guard let responder = NSApp.keyWindow?.firstResponder else { return false }
    return responder is NSTextView
  }
}
