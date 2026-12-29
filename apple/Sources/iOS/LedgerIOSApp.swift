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

        if appModel.authStore.showPrivacyMask || appModel.authStore.isLockedByBiometrics {
          PrivacyLockOverlay(isBiometricLock: appModel.authStore.isLockedByBiometrics) {
            Task { _ = await appModel.authStore.unlockWithBiometrics() }
          }
        }
      }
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
      .onChange(of: scenePhase) { _, newPhase in
        let mapped: AppLifecyclePhase = {
          switch newPhase {
          case .active: return .active
          case .inactive: return .inactive
          case .background: return .background
          @unknown default: return .inactive
          }
        }()
        appModel.authStore.handleIOSScenePhase(
          mapped,
          privacyMaskEnabled: privacyMaskEnabled,
          biometricLockEnabled: biometricLockEnabled,
          biometricTimeout: biometricTimeout
        )
        if mapped == .active && appModel.authStore.isAuthenticated {
          Task {
            await appModel.authStore.refreshSessionIfNeeded()
          }
        }
      }
    }
  }
}
