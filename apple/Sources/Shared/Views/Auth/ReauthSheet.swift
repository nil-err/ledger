import SwiftUI

/// 10-minute high-risk operation Reauth Sheet (`POST /api/auth/reauth`).
/// Never logs the user out or discards underlying screen state; replays the interrupted action once verified.
public struct ReauthSheet: View {
  @Bindable public var authStore: AuthSessionStore
  @State private var password: String = ""
  @FocusState private var isPasswordFocused: Bool

  public init(authStore: AuthSessionStore) {
    self.authStore = authStore
  }

  public var body: some View {
    NavigationStack {
      VStack(alignment: .leading, spacing: DesignTokens.Spacing.lg) {
        if let prompt = authStore.reauthPrompt {
          LedgerBanner(
            tone: .info,
            icon: "lock.shield.fill",
            title: "高敏操作安全复验",
            detail: "\(prompt.reason)。验证后 \(prompt.windowSeconds / 60) 分钟内无需重复输入密码，不会退出当前登录。"
          )

          VStack(alignment: .leading, spacing: 6) {
            Text("当前账户密码")
              .font(LedgerFont.secondary.weight(.medium))
              .foregroundStyle(DesignTokens.textSecondary)
            SecureField("请输入当前密码", text: $password)
              .textFieldStyle(.plain)
              .textContentType(.password)
              .focused($isPasswordFocused)
              .onSubmit { submit() }
              .ledgerInputFieldStyle()
          }

          if let error = prompt.errorMessage, !error.isEmpty {
            LedgerBanner(
              tone: .danger,
              icon: "exclamationmark.triangle.fill",
              title: "验证未通过",
              detail: error
            )
          }

          HStack(spacing: DesignTokens.Spacing.md) {
            Button("取消") {
              authStore.cancelReauthPrompt()
            }
            .buttonStyle(LedgerSecondaryButtonStyle())

            Button {
              submit()
            } label: {
              HStack(spacing: DesignTokens.Spacing.sm) {
                if prompt.isSubmitting {
                  ProgressView()
                    .controlSize(.small)
                    .tint(DesignTokens.textOnFill)
                }
                Text("验证并继续")
              }
              .frame(maxWidth: .infinity)
            }
            .buttonStyle(LedgerPrimaryButtonStyle())
            .disabled(prompt.isSubmitting || password.isEmpty)
          }
        }

        Spacer(minLength: 0)
      }
      .padding(DesignTokens.Spacing.xl)
      .ledgerCanvasBackground()
      .navigationTitle("身份复验")
      .inlineNavigationTitleStyle()
      .onAppear {
        isPasswordFocused = true
      }
    }
    #if os(macOS)
    .frame(minWidth: 420, idealWidth: 440, minHeight: 280)
    #else
    .presentationDetents([.medium])
    .presentationCornerRadius(DesignTokens.Radius.sheet)
    #endif
  }

  private func submit() {
    let entered = password
    Task {
      await authStore.submitReauthPassword(entered)
      if authStore.reauthPrompt == nil {
        password = ""
      }
    }
  }
}
