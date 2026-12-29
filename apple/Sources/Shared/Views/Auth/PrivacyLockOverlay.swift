import SwiftUI

/// Background privacy mask & optional biometric app lock overlay.
/// Strictly activated by `PrivacyMaskPolicy` (iOS `.background` ONLY, macOS `isHidden` ONLY).
public struct PrivacyLockOverlay: View {
  public let isBiometricLock: Bool
  public let onUnlock: () -> Void

  public init(isBiometricLock: Bool, onUnlock: @escaping () -> Void) {
    self.isBiometricLock = isBiometricLock
    self.onUnlock = onUnlock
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
        }

        if isBiometricLock {
          Button("解锁 Ledger", action: onUnlock)
            .buttonStyle(LedgerPrimaryButtonStyle())
            .padding(.top, DesignTokens.Spacing.xs)
        }
      }
      .padding(DesignTokens.Spacing.xxl)
    }
    .accessibilityAddTraits(.isModal)
  }
}
