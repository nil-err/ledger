import SwiftUI

@main
struct LedgerIOSApp: App {
  @State private var appModel = LedgerAppModel()
  @Environment(\.scenePhase) private var scenePhase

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
            IOSTabShellView(appModel: appModel)
          } else {
            LoginView(authStore: appModel.authStore)
          }
        }

        if let toast = appModel.toastMessage {
          LedgerToastBanner(message: toast)
            .padding(.bottom, 24)
            .padding(.horizontal, DesignTokens.Spacing.lg)
            .transition(.move(edge: .bottom).combined(with: .opacity))
        }
      }
      .ledgerPrivacyProtected(authStore: appModel.authStore)
      .animation(.easeInOut(duration: 0.2), value: appModel.toastMessage)
      .preferredColorScheme(appearanceMode.colorScheme)
      .task {
        // P1-5: Cold-start passes `biometricLockEnabled` so restored sessions lock BEFORE displaying data.
        await appModel.bootstrap(biometricLockEnabled: biometricLockEnabled)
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
      .sheet(item: Binding(
        get: { appModel.authStore.reauthPrompt },
        set: { next in
          if next == nil, let currentID = appModel.authStore.reauthPrompt?.id {
            appModel.authStore.cancelReauthPrompt(promptID: currentID)
          }
        }
      )) { prompt in
        ReauthSheet(authStore: appModel.authStore, promptID: prompt.id)
          .ledgerPrivacyProtected(authStore: appModel.authStore)
          .preferredColorScheme(appearanceMode.colorScheme)
      }
      .onChange(of: scenePhase) { _, newPhase in
        let mapped: AppLifecyclePhase = {
          switch newPhase {
          case .active: return .active
          case .inactive: return .inactive
          case .background: return .background
          @unknown default: return .inactive
          }
        }()
        // Hard rule: iOS privacy mask ONLY activates on `.background`, NEVER `.inactive`.
        appModel.authStore.handleIOSScenePhase(
          mapped,
          privacyMaskEnabled: privacyMaskEnabled,
          biometricLockEnabled: biometricLockEnabled,
          biometricTimeout: biometricTimeout
        )
        if mapped == .background {
          appModel.handlePrivacyObscured()
        }
        if mapped == .active && appModel.authStore.isAuthenticated {
          Task {
            await appModel.authStore.refreshSessionIfNeeded()
          }
        }
      }
    }
  }
}
