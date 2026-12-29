import SwiftUI

/// Background privacy mask & fail-closed biometric app lock overlay.
/// Strictly activated by `PrivacyMaskPolicy` (iOS `.background` ONLY, macOS `isHidden` ONLY).
public struct PrivacyLockOverlay: View {
  public let isBiometricLock: Bool
  public let errorMessage: String?
  public let onUnlock: () -> Void
  public let onSignOut: (() -> Void)?

  public init(
    isBiometricLock: Bool,
    errorMessage: String? = nil,
    onUnlock: @escaping () -> Void,
    onSignOut: (() -> Void)? = nil
  ) {
    self.isBiometricLock = isBiometricLock
    self.errorMessage = errorMessage
    self.onUnlock = onUnlock
    self.onSignOut = onSignOut
  }

  public var body: some View {
    ZStack {
      DesignTokens.bgCanvas
        .ignoresSafeArea()
        .overlay(.ultraThinMaterial)

      VStack(spacing: DesignTokens.Spacing.lg) {
        RoundedRectangle(cornerRadius: 16, style: .continuous)
          .fill(DesignTokens.brandFill)
          .frame(width: 60, height: 60)
          .overlay(
            Image(systemName: isBiometricLock ? "lock.fill" : "eye.slash.fill")
              .font(.system(size: 26, weight: .semibold))
              .foregroundStyle(DesignTokens.textOnFill)
          )

        VStack(spacing: DesignTokens.Spacing.xs) {
          Text("Ledger 已开启隐私保护")
            .font(LedgerFont.sectionTitle)
            .foregroundStyle(DesignTokens.textPrimary)
          Text(isBiometricLock ? "请使用面容 ID / 触控 ID 或设备密码解锁" : "财务数据已在后台自动遮罩")
            .font(LedgerFont.secondary)
            .foregroundStyle(DesignTokens.textSecondary)
            .multilineTextAlignment(.center)
        }

        if let errorMessage, !errorMessage.isEmpty, isBiometricLock {
          Text(errorMessage)
            .font(LedgerFont.meta)
            .foregroundStyle(DesignTokens.danger)
            .multilineTextAlignment(.center)
            .frame(maxWidth: 340)
        }

        if isBiometricLock {
          VStack(spacing: DesignTokens.Spacing.sm) {
            Button("解锁 Ledger", action: onUnlock)
              .buttonStyle(LedgerPrimaryButtonStyle())

            if let onSignOut {
              Button("退出登录", role: .destructive, action: onSignOut)
                .font(LedgerFont.meta.weight(.semibold))
                .foregroundStyle(DesignTokens.textSecondary)
                .buttonStyle(.plain)
            }
          }
          .padding(.top, DesignTokens.Spacing.xs)
        }
      }
      .padding(DesignTokens.Spacing.xxl)
    }
    .accessibilityAddTraits(.isModal)
  }
}

/// P1-5 + R2 P1-4: Covers ALL presentation layers (root windows, Sheets, and macOS Settings window) whenever
/// `authStore.shouldObscureContent` (`showPrivacyMask || isLockedByBiometrics`) is active, and hosts an
/// independent keep-only logout confirmation dialog when locked with pending drafts so cold-start lock screen
/// never deadlocks (even when `SettingsView` is unmounted) and never exposes draft destruction before unlock.
public struct LedgerPrivacyProtectedModifier: ViewModifier {
  @Bindable public var authStore: AuthSessionStore
  @State private var lockedLogoutConfirmation: LogoutOutboxConfirmation?

  public func body(content: Content) -> some View {
    ZStack {
      content
        .allowsHitTesting(!authStore.shouldObscureContent)

      if authStore.shouldObscureContent {
        PrivacyLockOverlay(
          isBiometricLock: authStore.isLockedByBiometrics,
          errorMessage: authStore.biometricUnlockError,
          onUnlock: {
            Task { _ = await authStore.unlockWithBiometrics() }
          },
          onSignOut: authStore.isLockedByBiometrics ? {
            Task {
              lockedLogoutConfirmation = await authStore.requestLockedScreenLogout()
            }
          } : nil
        )
      }
    }
    .onChange(of: authStore.isLockedByBiometrics) { _, locked in
      if !locked {
        lockedLogoutConfirmation = nil
      }
    }
    .onChange(of: authStore.sessionGen) { _, _ in
      lockedLogoutConfirmation = nil
    }
    .confirmationDialog(
      "保留本地草稿并退出登录？",
      isPresented: Binding(
        get: { lockedLogoutConfirmation != nil },
        set: { isPresented in
          if !isPresented, let pending = lockedLogoutConfirmation {
            lockedLogoutConfirmation = nil
            authStore.cancelLockedScreenLogout(confirmationID: pending.id)
          }
        }
      ),
      presenting: lockedLogoutConfirmation
    ) { confirm in
      // R2 P1-4: Lock-screen confirmation ONLY allows keep-local-drafts logout or cancel — NEVER destroy!
      Button("保留 \(confirm.pendingCount) 笔草稿并退出登录") {
        lockedLogoutConfirmation = nil
        Task { await authStore.confirmLockedScreenLogout(confirmation: confirm) }
      }
      Button("取消", role: .cancel) {
        lockedLogoutConfirmation = nil
        authStore.cancelLockedScreenLogout(confirmationID: confirm.id)
      }
    } message: { confirm in
      Text("当前处于未解锁状态。为保护本地未提交的 \(confirm.pendingCount) 笔记账草稿，本次退出将仅安全保留草稿（切换其他账号登录时完全不可见），不可在锁屏状态销毁。")
    }
  }
}

public extension View {
  func ledgerPrivacyProtected(authStore: AuthSessionStore) -> some View {
    modifier(LedgerPrivacyProtectedModifier(authStore: authStore))
  }
}
